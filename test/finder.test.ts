import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/server/db/index.js';
import { PlexClient } from '../src/server/plex/client.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import type { Candidate, FinderModel, FindResult, MovieFilters, Ranking } from '../src/server/assistant/finder.js';
import type { LibraryItemsResponse } from '../src/server/db/queries.js';
import { FakePlex } from './fixtures/fake-plex.js';
import { testConfig } from './helpers.js';

const noFilters: MovieFilters = {
    genres: [], excludedGenres: [], yearMin: null, yearMax: null, minMinutes: null, maxMinutes: null,
    watched: 'any', viewers: [], contentRatings: [], actors: [], directors: [], includeShorts: false
};

// A finder model that returns scripted filters and ranks the candidates it is given in order
const rankInOrder = (candidates: Candidate[]): Ranking => ({
    results: candidates.map(candidate => ({ id: candidate.id, reason: `Fits: ${candidate.title}` })),
    note: null
});

class StubModel implements FinderModel {
    filters: MovieFilters = noFilters;
    ranking = rankInOrder;
    fail: Error | null = null;
    interpreted: { request: string; genres: string[]; contentRatings: string[] }[] = [];
    ranked: { request: string; candidates: Candidate[] }[] = [];

    async interpret(request: string, vocabulary: { genres: string[]; contentRatings: string[] }) {
        if (this.fail) throw this.fail;
        this.interpreted.push({ request, ...vocabulary });
        return this.filters;
    }

    async rank(request: string, _filters: MovieFilters, candidates: Candidate[]) {
        this.ranked.push({ request, candidates });
        return this.ranking(candidates);
    }
}

describe('find a movie', () => {
    let plex: FakePlex;
    let app: FastifyInstance;
    let model: StubModel;
    let movies: LibraryItemsResponse;

    const start = async (overrides = {}, finderModel: FinderModel | undefined = model) => {
        const built = await buildApp({
            config: testConfig({ plexUrl: plex.url, plexToken: plex.token, ...overrides }),
            db: openDatabase(':memory:'),
            plex: new PlexClient({ url: plex.url, token: plex.token }),
            finderModel
        });
        await built.sync.run();
        return built;
    };

    beforeAll(async () => {
        plex = new FakePlex({ movies: 60, shows: 2, castSize: 8 });
        await plex.listen();
        model = new StubModel();
        app = await start();
        movies = (await app.inject({ method: 'GET', url: '/api/libraries/1/items' })).json();
    });

    afterAll(async () => {
        await app.close();
        await plex.close();
    });

    beforeEach(() => {
        model.filters = noFilters;
        model.ranking = rankInOrder;
        model.fail = null;
        model.interpreted.length = 0;
        model.ranked.length = 0;
    });

    const find = (request: unknown, libraryId = 1, target = app) =>
        target.inject({ method: 'POST', url: `/api/libraries/${libraryId}/find`, payload: { request } as object });
    const minutes = (item: { durationMs: number | null }) => Math.round((item.durationMs ?? 0) / 60000);
    const personName = (id: number) => movies.people[id].name;

    it('reports whether the feature is available', async () => {
        expect((await app.inject({ method: 'GET', url: '/api/libraries' })).json().findMovie).toBe(true);
        const without = await buildApp({ config: testConfig({ plexUrl: plex.url, plexToken: plex.token }), db: openDatabase(':memory:'), plex: new PlexClient({ url: plex.url, token: plex.token }) });
        expect((await without.inject({ method: 'GET', url: '/api/libraries' })).json().findMovie).toBe(false);
        expect((await without.inject({ method: 'POST', url: '/api/libraries/1/find', payload: { request: 'something funny' } })).statusCode).toBe(503);
        await without.close();
    });

    it('gives the model the library\'s genres and ratings, and returns at most 25 ranked movies with reasons', async () => {
        const response = await find('  something light for tonight ');
        expect(response.statusCode).toBe(200);
        const body = response.json() as FindResult;

        expect(model.interpreted[0].request).toBe('something light for tonight');
        expect(model.interpreted[0].genres).toEqual([...new Set(movies.items.flatMap(item => item.genres))].sort());
        expect(model.interpreted[0].contentRatings).toEqual([...new Set(movies.items.map(item => item.contentRating))].sort());

        // Shorts stay out unless asked for
        const features = movies.items.filter(item => minutes(item) > 40);
        expect(features.length).toBeLessThan(movies.items.length);
        expect(body).toMatchObject({ request: 'something light for tonight', librarySize: 60, candidateCount: features.length, note: null });
        expect(body.results).toHaveLength(25);
        expect(body.results[0]).toEqual({ id: model.ranked[0].candidates[0].id, reason: expect.stringContaining('Fits') });
    });

    it('describes each candidate with its cast, director and plot summary', async () => {
        await find('anything');
        const candidate = model.ranked[0].candidates[0];
        const item = movies.items.find(entry => entry.id === candidate.id)!;
        expect(candidate).toMatchObject({
            title: item.title,
            year: item.year,
            genres: item.genres,
            minutes: minutes(item),
            contentRating: item.contentRating,
            watched: item.watched,
            directors: item.directors.map(personName),
            actors: item.actors.slice(0, 6).map(personName),
            summary: expect.stringContaining('Summary of')
        });
    });

    it('applies the filters the model reads from the request before ranking', async () => {
        model.filters = { ...noFilters, yearMin: 1970, yearMax: 2015, maxMinutes: 170, watched: 'unwatched' };
        const body = (await find('an unwatched one from the 70s to 2015 under three hours')).json() as FindResult;

        const features = movies.items.filter(item => minutes(item) > 40);
        const expected = features.filter(item => item.year! >= 1970 && item.year! <= 2015 && minutes(item) <= 170 && !item.watched).map(item => item.id).sort();
        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(features.length);
        expect(model.ranked[0].candidates.map(candidate => candidate.id).sort()).toEqual(expected);
        expect(body.candidateCount).toBe(expected.length);
        expect(body.filters).toMatchObject({ yearMin: 1970, watched: 'unwatched' });

        // Genres match whatever the capitalisation
        const genre = features[0].genres[0];
        model.ranked.length = 0;
        model.filters = { ...noFilters, genres: [genre.toUpperCase()], minMinutes: 100, watched: 'watched' };
        await find('a rewatch');
        const rewatches = features.filter(item => item.genres.includes(genre) && minutes(item) >= 100 && item.watched).map(item => item.id).sort();
        expect(model.ranked.flatMap(call => call.candidates.map(candidate => candidate.id)).sort()).toEqual(rewatches);
    });

    it('filters by content rating, excluded genre and people, matching names loosely', async () => {
        const target = movies.items.find(item => minutes(item) > 40)!;
        const actor = personName(target.actors[target.actors.length - 1]);
        const director = personName(target.directors[0]);
        model.filters = { ...noFilters, actors: [actor.toUpperCase().replace(' ', '  ')], directors: [director, 'Nobody Atall'], contentRatings: [target.contentRating!.toLowerCase()] };
        await find('with that actor');
        const ids = model.ranked[0].candidates.map(candidate => candidate.id);
        expect(ids).toContain(target.id);
        for (const id of ids) {
            const item = movies.items.find(entry => entry.id === id)!;
            expect(item.actors.map(personName)).toContain(actor);
            expect(item.directors.map(personName)).toContain(director);
            expect(item.contentRating).toBe(target.contentRating);
        }

        model.ranked.length = 0;
        model.filters = { ...noFilters, excludedGenres: [target.genres[0]] };
        await find('not that genre');
        expect(model.ranked[0].candidates.some(candidate => candidate.genres.includes(target.genres[0]))).toBe(false);
    });

    it('includes shorts when the request asks for them', async () => {
        model.filters = { ...noFilters, includeShorts: true, maxMinutes: 40 };
        await find('a short film');
        const candidates = model.ranked[0].candidates;
        expect(candidates.length).toBeGreaterThan(0);
        expect(candidates.every(candidate => candidate.minutes! <= 40)).toBe(true);
    });

    it('answers without ranking when nothing matches or a named person is not in the library', async () => {
        model.filters = { ...noFilters, yearMin: 2990 };
        const none = (await find('from the far future')).json() as FindResult;
        expect(none).toMatchObject({ candidateCount: 0, results: [], note: expect.stringContaining('No movies') });

        model.filters = { ...noFilters, actors: ['Zaphod Beeblebrox'] };
        const unknown = (await find('with Zaphod')).json() as FindResult;
        expect(unknown).toMatchObject({ results: [], note: expect.stringContaining('Zaphod Beeblebrox') });
        expect(model.ranked).toHaveLength(0);
    });

    it('keeps only movies that were offered, once each, and passes on the model\'s note', async () => {
        model.ranking = candidates => ({
            results: [
                { id: candidates[1].id, reason: 'second' },
                { id: 987654, reason: 'made up' },
                { id: candidates[1].id, reason: 'again' },
                { id: candidates[0].id, reason: 'first' }
            ],
            note: 'Only two really fit.'
        });
        const body = (await find('picky')).json() as FindResult;
        const [first, second] = model.ranked[0].candidates;
        expect(body.results).toEqual([{ id: second.id, reason: 'second' }, { id: first.id, reason: 'first' }]);
        expect(body.note).toBe('Only two really fit.');
    });

    it('rejects other libraries, malformed requests and requests another site could send', async () => {
        expect((await find('a show', 2)).statusCode).toBe(404);
        expect((await find('anything', 999)).statusCode).toBe(404);
        expect((await find('')).statusCode).toBe(400);
        expect((await find('x'.repeat(1001))).statusCode).toBe(400);
        const form = await app.inject({ method: 'POST', url: '/api/libraries/1/find', headers: { 'content-type': 'text/plain' }, payload: '{"request":"anything"}' });
        expect(form.statusCode).toBeGreaterThanOrEqual(400);
        expect(model.interpreted).toHaveLength(0);
    });

    it('reports a failed Claude call without details', async () => {
        model.fail = new Error('secret detail about the upstream failure');
        const response = await find('anything');
        expect(response.statusCode).toBe(502);
        expect(response.body).not.toContain('secret detail');
    });

    it('stops at the daily limit', async () => {
        const limited = await start({ findMovieDailyLimit: 2 });
        expect((await find('one', 1, limited)).statusCode).toBe(200);
        expect((await find('two', 1, limited)).statusCode).toBe(200);
        const third = await find('three', 1, limited);
        expect(third.statusCode).toBe(429);
        expect(third.json().error).toContain('2 searches');
        await limited.close();
    });

    it('reads its settings from the environment', () => {
        const env = { PLEX_URL: 'http://plex:32400', PLEX_TOKEN: 't' };
        expect(loadConfig(env)).toMatchObject({ anthropicApiKey: '', findMovieModel: 'claude-opus-5-5', findMovieDailyLimit: 50 });
        expect(loadConfig({ ...env, ANTHROPIC_API_KEY: 'key', FIND_MOVIE_MODEL: 'claude-haiku-5-5', FIND_MOVIE_DAILY_LIMIT: '5' }))
            .toMatchObject({ anthropicApiKey: 'key', findMovieModel: 'claude-haiku-5-5', findMovieDailyLimit: 5 });
    });
});
