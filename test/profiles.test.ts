import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/server/db/index.js';
import { PlexClient } from '../src/server/plex/client.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import type { Candidate, FinderModel, MovieFilters } from '../src/server/assistant/finder.js';
import type { ItemDetail, LibraryItemsResponse, PersonDetail } from '../src/server/db/queries.js';
import { FakePlex, type FakeUser } from './fixtures/fake-plex.js';
import { testConfig } from './helpers.js';

const env = { PLEX_URL: 'http://plex.test:32400', PLEX_TOKEN: 'owner-token' };

describe('profile configuration', () => {
    it('reads names and tokens, with the owner called Owner unless named', () => {
        const config = loadConfig({ ...env, PLEX_PROFILES: ' Alex=alex-token , Sam = sam-token ' });
        expect(config.plexOwnerName).toBe('Owner');
        expect(config.plexProfiles).toEqual([{ name: 'Alex', token: 'alex-token' }, { name: 'Sam', token: 'sam-token' }]);
        expect(loadConfig(env).plexProfiles).toEqual([]);
        expect(loadConfig({ ...env, PLEX_OWNER_NAME: 'Robin' }).plexOwnerName).toBe('Robin');
    });

    it('leaves out an entry that carries the owner\'s own token, whatever it is called', () => {
        const config = loadConfig({ ...env, PLEX_OWNER_NAME: 'Robin', PLEX_PROFILES: 'Robin=owner-token,Alex=alex-token,Me=owner-token' });
        expect(config.plexProfiles).toEqual([{ name: 'Alex', token: 'alex-token' }]);
    });

    it('rejects malformed and repeated entries without repeating a token', () => {
        for (const value of ['secret-token', 'Alex=', '=secret-token', 'Alex=secret-token,alex=other-token', 'Owner=secret-token']) {
            let message = '';
            try {
                loadConfig({ ...env, PLEX_PROFILES: value });
            } catch (error) {
                message = (error as Error).message;
            }
            expect(message).toContain('PLEX_PROFILES');
            expect(message).not.toContain('secret-token');
        }
    });
});

// Returns scripted filters and ranks every candidate it is given
class StubModel implements FinderModel {
    filters: MovieFilters = {
        genres: [], excludedGenres: [], yearMin: null, yearMax: null, minMinutes: null, maxMinutes: null,
        watched: 'watched', viewers: [], contentRatings: [], actors: [], directors: [], includeShorts: true
    };

    asked: { profiles: string[]; asking: string }[] = [];

    async interpret(_request: string, vocabulary: { profiles: string[]; asking: string }) {
        this.asked.push({ profiles: vocabulary.profiles, asking: vocabulary.asking });
        return this.filters;
    }

    async rank(_request: string, _filters: MovieFilters, candidates: Candidate[]) {
        return { results: candidates.map(candidate => ({ id: candidate.id, reason: 'Fits' })), note: null };
    }
}

describe('profiles', () => {
    let plex: FakePlex;
    let app: FastifyInstance;
    let alex: FakeUser;
    const model = new StubModel();
    let alexId: number;
    let movieLibrary: number;
    let showLibrary: number;
    let ownerMovies: LibraryItemsResponse['items'];
    let ownerShows: LibraryItemsResponse['items'];
    // A movie only Alex has watched, and a show Alex has watched two episodes of
    let alexMovie: LibraryItemsResponse['items'][number];
    let alexShow: LibraryItemsResponse['items'][number];
    let alexEpisodes: string[];

    const get = async <T>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
    const items = async (libraryId: number, profile?: number) =>
        (await get<LibraryItemsResponse>(`/api/libraries/${libraryId}/items${profile ? `?profile=${profile}` : ''}`)).items;
    const watchedIds = (list: LibraryItemsResponse['items']) => list.filter(item => item.watched).map(item => item.id);

    beforeAll(async () => {
        plex = new FakePlex({ movies: 12, shows: 3, castSize: 4 });
        await plex.listen();
        alex = plex.addUser('alex-token');
        plex.addUser('sam-token');
        app = await buildApp({
            config: testConfig({
                plexUrl: plex.url,
                plexToken: plex.token,
                plexOwnerName: 'Robin',
                plexProfiles: [{ name: 'Alex', token: 'alex-token' }, { name: 'Sam', token: 'sam-token' }, { name: 'Stranger', token: 'unknown-token' }]
            }),
            db: openDatabase(':memory:'),
            plex: new PlexClient({ url: plex.url, token: plex.token }),
            finderModel: model
        });
        await app.sync.run();
        const { libraries, profiles } = await get<{ libraries: { id: number; type: string }[]; profiles: { id: number; name: string }[] }>('/api/libraries');
        movieLibrary = libraries.find(library => library.type === 'movie')!.id;
        showLibrary = libraries.find(library => library.type === 'show')!.id;
        alexId = profiles.find(profile => profile.name === 'Alex')!.id;
        ownerMovies = await items(movieLibrary);
        ownerShows = await items(showLibrary);
        alexMovie = ownerMovies.find(item => !item.watched)!;
        alexShow = ownerShows[0];
        alexEpisodes = plex.episodes.get(alexShow.ratingKey)!.slice(0, 2).map(episode => episode.ratingKey);
        expect(alexMovie).toBeDefined();
        expect(watchedIds(ownerMovies).length).toBeGreaterThan(0);
        expect(alexEpisodes).toHaveLength(2);
    });

    afterAll(async () => {
        await app.close();
        await plex.close();
    });

    beforeEach(async () => {
        plex.failRequest = () => undefined;
        plex.commands.length = 0;
        alex.hiddenLibraries.clear();
        alex.watched = new Set([alexMovie.ratingKey, ...alexEpisodes]);
        await app.sync.run();
    });

    it('lists the owner first, then the configured profiles', async () => {
        const { profiles } = await get<{ profiles: { id: number; name: string }[] }>('/api/libraries');
        expect(profiles.map(profile => profile.name)).toEqual(['Robin', 'Alex', 'Sam', 'Stranger']);
        expect(profiles[0].id).toBe(0);
        expect(new Set(profiles.map(profile => profile.id)).size).toBe(4);
    });

    it('shows each profile its own watched movies and leaves the owner\'s alone', async () => {
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([alexMovie.id]);
        expect(await items(movieLibrary)).toEqual(ownerMovies);
        expect(await items(movieLibrary, 0)).toEqual(ownerMovies);
        const sam = (await get<{ profiles: { id: number; name: string }[] }>('/api/libraries')).profiles.find(profile => profile.name === 'Sam')!;
        expect(watchedIds(await items(movieLibrary, sam.id))).toEqual([]);
        // Everything but the watched state is the same for everyone
        const strip = (list: LibraryItemsResponse['items']) => list.map(({ watched, viewCount, lastViewedAt, ...rest }) => rest);
        expect(strip(await items(movieLibrary, alexId))).toEqual(strip(ownerMovies));
    });

    it('counts a profile\'s watched episodes and marks them on the show\'s page', async () => {
        const shows = await items(showLibrary, alexId);
        expect(shows.map(show => show.viewedLeafCount)).toEqual(ownerShows.map(show => (show.id === alexShow.id ? 2 : 0)));
        const detail = await get<ItemDetail>(`/api/items/${alexShow.id}?profile=${alexId}`);
        expect(detail.viewedLeafCount).toBe(2);
        expect(detail.episodes!.filter(episode => episode.watched)).toHaveLength(2);
        const untouched = ownerShows.find(show => show.id !== alexShow.id)!;
        expect((await get<ItemDetail>(`/api/items/${untouched.id}?profile=${alexId}`)).episodes!.some(episode => episode.watched)).toBe(false);
        // The owner's own episode marks are whatever Plex reports for the owner
        const ownerDetail = await get<ItemDetail>(`/api/items/${alexShow.id}`);
        expect(ownerDetail.episodes!.filter(episode => episode.watched)).toHaveLength(alexShow.viewedLeafCount ?? 0);
    });

    it('carries the profile onto title and person pages', async () => {
        expect((await get<ItemDetail>(`/api/items/${alexMovie.id}?profile=${alexId}`)).watched).toBe(true);
        expect((await get<ItemDetail>(`/api/items/${alexMovie.id}`)).watched).toBe(false);
        const personId = alexMovie.actors[0];
        const credit = (person: PersonDetail) => person.credits.find(entry => entry.itemId === alexMovie.id)!;
        expect(credit(await get<PersonDetail>(`/api/people/${personId}?profile=${alexId}`)).watched).toBe(true);
        expect(credit(await get<PersonDetail>(`/api/people/${personId}`)).watched).toBe(false);
    });

    it('follows a profile\'s watched state as it changes in Plex', async () => {
        const another = ownerMovies.find(item => item.id !== alexMovie.id)!;
        alex.watched = new Set([another.ratingKey, alexEpisodes[0]]);
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([another.id]);
        expect((await get<ItemDetail>(`/api/items/${alexShow.id}?profile=${alexId}`)).episodes!.filter(episode => episode.watched)).toHaveLength(1);
        alex.watched = new Set();
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([]);
        const detail = await get<ItemDetail>(`/api/items/${alexShow.id}?profile=${alexId}`);
        expect(detail.viewedLeafCount).toBe(0);
        expect(detail.episodes!.some(episode => episode.watched)).toBe(false);
    });

    it('gives each profile its own cache entry', async () => {
        const url = `/api/libraries/${movieLibrary}/items`;
        const owner = await app.inject({ method: 'GET', url });
        const profile = await app.inject({ method: 'GET', url: `${url}?profile=${alexId}` });
        expect(profile.headers.etag).not.toBe(owner.headers.etag);
        const again = await app.inject({ method: 'GET', url: `${url}?profile=${alexId}`, headers: { 'if-none-match': profile.headers.etag as string } });
        expect(again.statusCode).toBe(304);
    });

    it('refuses a profile that is not configured', async () => {
        for (const url of [`/api/libraries/${movieLibrary}/items?profile=999`, `/api/items/${alexMovie.id}?profile=999`, `/api/people/${alexMovie.actors[0]}?profile=999`]) {
            const response = await app.inject({ method: 'GET', url });
            expect(response.statusCode).toBe(400);
            expect(response.json().error).toBe('Unknown profile');
        }
        expect((await app.inject({ method: 'GET', url: `/api/libraries/${movieLibrary}/items?profile=x` })).statusCode).toBe(400);
    });

    it('treats a library the profile cannot see as unwatched', async () => {
        alex.hiddenLibraries.add(plex.libraries.find(library => library.type === 'movie')!.key);
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([]);
        expect((await items(showLibrary, alexId)).find(show => show.id === alexShow.id)!.viewedLeafCount).toBe(2);
    });

    it('reports a profile whose token Plex rejects, and still syncs everyone else', async () => {
        const status = await app.sync.run();
        expect(status.state).toBe('idle');
        // Only the Stranger's token is unknown to Plex
        expect(status.failedBatches).toBe(1);
        expect(status.error).toContain('1 request(s) to Plex failed');
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([alexMovie.id]);
    });

    it('keeps a profile\'s state when Plex fails part-way, and catches up afterwards', async () => {
        const another = ownerMovies.find(item => item.id !== alexMovie.id)!;
        alex.watched = new Set([another.ratingKey]);
        plex.failRequest = (path, token) => (token === 'alex-token' && path.endsWith('/all') ? 500 : undefined);
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([alexMovie.id]);
        plex.failRequest = () => undefined;
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toEqual([another.id]);
    });

    it('finds movies by the profile\'s watched state', async () => {
        const find = async (profile?: number) => (await app.inject({
            method: 'POST', url: `/api/libraries/${movieLibrary}/find`, payload: { request: 'something to rewatch', ...(profile ? { profile } : {}) }
        })).json() as { results: { id: number }[] };
        expect((await find(alexId)).results.map(result => result.id)).toEqual([alexMovie.id]);
        const owner = (await find()).results.map(result => result.id);
        expect(owner).not.toContain(alexMovie.id);
        expect(owner.length).toBeGreaterThan(0);
        expect((await app.inject({ method: 'POST', url: `/api/libraries/${movieLibrary}/find`, payload: { request: 'anything', profile: 999 } })).statusCode).toBe(400);
    });

    it('finds movies by the watched state of the people a request names', async () => {
        const find = async (filters: Partial<MovieFilters>, profile?: number) => {
            Object.assign(model.filters, { watched: 'watched', viewers: [] }, filters);
            const result = (await app.inject({
                method: 'POST', url: `/api/libraries/${movieLibrary}/find`, payload: { request: 'something', ...(profile ? { profile } : {}) }
            })).json() as { results: { id: number }[]; filters: MovieFilters };
            return { ids: result.results.map(entry => entry.id).sort((a, b) => a - b), viewers: result.filters.viewers };
        };
        const ownerWatched = watchedIds(ownerMovies);
        // Both have seen it: nothing, until Alex has also seen one of the owner's
        expect((await find({ viewers: ['Robin', 'alex'] })).ids).toEqual([]);
        alex.watched.add(ownerMovies.find(item => item.id === ownerWatched[0])!.ratingKey);
        await app.sync.run();
        expect(await find({ viewers: ['Robin', 'alex'] })).toEqual({ ids: [ownerWatched[0]], viewers: ['Robin', 'Alex'] });
        // Neither has seen it
        const neither = await find({ watched: 'unwatched', viewers: ['Alex', 'Robin'] });
        expect(neither.ids).toEqual(ownerMovies.filter(item => !item.watched && item.id !== alexMovie.id).map(item => item.id).sort((a, b) => a - b));
        // Someone else's history, asked from the owner's seat
        expect(await find({ viewers: ['Alex'] })).toEqual({ ids: [ownerWatched[0], alexMovie.id].sort((a, b) => a - b), viewers: ['Alex'] });
        // Naming only the person asking, or someone who isn't a profile, is the same as naming nobody
        expect(await find({ viewers: ['Alex'] }, alexId)).toEqual({ ids: [ownerWatched[0], alexMovie.id].sort((a, b) => a - b), viewers: [] });
        expect(await find({ viewers: ['Grandma'] })).toEqual({ ids: [...ownerWatched].sort((a, b) => a - b), viewers: [] });
        expect(model.asked.at(-1)).toEqual({ profiles: ['Robin', 'Alex', 'Sam', 'Stranger'], asking: 'Robin' });
        expect(model.asked.at(-2)!.asking).toBe('Alex');
        Object.assign(model.filters, { watched: 'watched', viewers: [] });
    });

    it('marks a movie watched and unwatched in Plex for the profile, and shows it at once', async () => {
        const mark = (itemId: number, payload: object) => app.inject({ method: 'POST', url: `/api/items/${itemId}/watched`, payload });
        const target = ownerMovies.find(item => !item.watched && item.id !== alexMovie.id)!;
        const before = (await app.inject({ method: 'GET', url: `/api/libraries/${movieLibrary}/items?profile=${alexId}` })).headers.etag;

        expect((await mark(target.id, { watched: true, profile: alexId })).json()).toEqual({ watched: true });
        expect(alex.watched.has(target.ratingKey)).toBe(true);
        // Shown without a sync, under a new cache entry, and only for that profile
        const after = await app.inject({ method: 'GET', url: `/api/libraries/${movieLibrary}/items?profile=${alexId}` });
        expect(after.headers.etag).not.toBe(before);
        expect(watchedIds((after.json() as LibraryItemsResponse).items)).toContain(target.id);
        expect(watchedIds(await items(movieLibrary))).not.toContain(target.id);
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary, alexId))).toContain(target.id);

        await mark(target.id, { watched: false, profile: alexId });
        expect(alex.watched.has(target.ratingKey)).toBe(false);
        expect(watchedIds(await items(movieLibrary, alexId))).not.toContain(target.id);

        // The owner, the same way
        await mark(target.id, { watched: true });
        expect(watchedIds(await items(movieLibrary))).toContain(target.id);
        await app.sync.run();
        expect(watchedIds(await items(movieLibrary))).toContain(target.id);
        await mark(target.id, { watched: false });
        expect(watchedIds(await items(movieLibrary))).not.toContain(target.id);
        await app.sync.run();
        expect(await items(movieLibrary)).toEqual(ownerMovies);
    });

    it('refuses to mark shows, unknown titles and unknown profiles, and reports a refusal by Plex', async () => {
        const mark = (itemId: number, payload: object) => app.inject({ method: 'POST', url: `/api/items/${itemId}/watched`, payload });
        expect((await mark(alexShow.id, { watched: true })).statusCode).toBe(400);
        expect((await mark(99999, { watched: true })).statusCode).toBe(404);
        expect((await mark(alexMovie.id, { watched: true, profile: 999 })).statusCode).toBe(400);
        expect((await mark(alexMovie.id, {})).statusCode).toBe(400);
        plex.failRequest = path => (path.startsWith('/:/') ? 500 : undefined);
        const target = ownerMovies.find(item => !item.watched && item.id !== alexMovie.id)!;
        const refused = await mark(target.id, { watched: true });
        expect(refused.statusCode).toBe(502);
        expect(watchedIds(await items(movieLibrary))).not.toContain(target.id);
    });

    it('plays as the profile, so the playback lands in that person\'s history', async () => {
        const play = (payload: object) => app.inject({ method: 'POST', url: `/api/items/${alexMovie.id}/play`, payload });
        const response = await play({ playerId: 'fake-player-tv', profile: alexId });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ player: { id: 'fake-player-tv' }, asOwner: false });
        const queueId = [...plex.playQueues.keys()].at(-1)!;
        expect(plex.playQueueTokens.get(queueId)).toBe('alex-token');
        const command = plex.commands.at(-1)!;
        expect(command.params).toMatchObject({ containerKey: `/playQueues/${queueId}?window=100&own=1`, token: 'transient-alex-token' });
        // The command itself is still relayed with the owner's access, and no real token reaches the player
        expect(command.token).toBe(plex.token);
        expect(JSON.stringify(command.params)).not.toContain('"alex-token"');

        const asOwner = await play({ playerId: 'fake-player-tv' });
        expect(asOwner.json().asOwner).toBe(false);
        expect(plex.playQueueTokens.get([...plex.playQueues.keys()].at(-1)!)).toBe(plex.token);
        expect(plex.commands.at(-1)!.params.token).toBe(plex.transientToken);
        expect((await play({ playerId: 'fake-player-tv', profile: 999 })).statusCode).toBe(400);
    });

    it('plays as the owner, and says so, when Plex will not prepare playback for the profile', async () => {
        plex.failRequest = (path, token) => (token === 'alex-token' && path === '/security/token' ? 403 : undefined);
        const response = await app.inject({ method: 'POST', url: `/api/items/${alexMovie.id}/play`, payload: { playerId: 'fake-player-tv', profile: alexId } });
        expect(response.statusCode).toBe(200);
        expect(response.json().asOwner).toBe(true);
        const queueId = [...plex.playQueues.keys()].at(-1)!;
        expect(plex.playQueueTokens.get(queueId)).toBe(plex.token);
        expect(plex.commands.at(-1)!.params).toMatchObject({ containerKey: `/playQueues/${queueId}?window=100&own=1`, token: plex.transientToken });
    });

    it('forgets a profile that is no longer configured', async () => {
        const db = openDatabase(':memory:');
        const build = (profiles: { name: string; token: string }[]) => buildApp({
            config: testConfig({ plexUrl: plex.url, plexToken: plex.token, plexProfiles: profiles }),
            db,
            plex: new PlexClient({ url: plex.url, token: plex.token })
        });
        const first = await build([{ name: 'Alex', token: 'alex-token' }, { name: 'Sam', token: 'sam-token' }]);
        await first.sync.run();
        const before = (await first.inject({ method: 'GET', url: '/api/libraries' })).json().profiles as { id: number; name: string }[];
        await first.close();
        const second = await build([{ name: 'Sam', token: 'sam-token' }, { name: 'Jo', token: 'sam-token' }]);
        const after = (await second.inject({ method: 'GET', url: '/api/libraries' })).json().profiles as { id: number; name: string }[];
        await second.close();
        const id = (list: { id: number; name: string }[], name: string) => list.find(profile => profile.name === name)?.id;
        expect(after.map(profile => profile.name)).toEqual(['Owner', 'Sam', 'Jo']);
        expect(id(after, 'Sam')).toBe(id(before, 'Sam'));
        // A removed profile's id is never handed to someone else, and its watched state goes with it
        expect(id(after, 'Jo')).not.toBe(id(before, 'Alex'));
        expect((db.prepare('SELECT COUNT(*) AS count FROM profile_items WHERE profile_id = ?').get(id(before, 'Alex')) as { count: number }).count).toBe(0);
    });
});
