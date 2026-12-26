import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { itemSummaries, libraryItems, watchedItemIds } from '../db/queries.js';
import type { Profiles } from '../profiles.js';

// What a request says outright, applied to the library before anything is ranked
export interface MovieFilters {
    genres: string[];                // any of these
    excludedGenres: string[];        // none of these
    yearMin: number | null;
    yearMax: number | null;
    minMinutes: number | null;
    maxMinutes: number | null;
    watched: 'watched' | 'unwatched' | 'any';
    // Profiles whose history `watched` is about: unwatched by every one of them, or watched by them all.
    // Empty for the person asking.
    viewers: string[];
    contentRatings: string[];        // any of these, e.g. G and PG for a family film
    actors: string[];                // all of these appear in it
    directors: string[];             // any of these directed it
    includeShorts: boolean;
}

// A movie as the ranking model sees it
export interface Candidate {
    id: number;
    title: string;
    year: number | null;
    genres: string[];
    minutes: number | null;
    contentRating: string | null;
    rating: number | null;           // audience, 0-10
    criticRating: number | null;     // 0-10
    watched: boolean;                // by any of the viewers
    watchedBy?: string[];            // which of them, when the request is about several people
    directors: string[];
    actors: string[];                // top billed
    summary: string | null;          // left out of large candidate sets
}

export interface RankedMovie {
    id: number;
    reason: string;
}

export interface Ranking {
    results: RankedMovie[];
    note: string | null;
}

export interface LibraryVocabulary {
    genres: string[];
    contentRatings: string[];
    today: string;                   // YYYY-MM-DD
    profiles: string[];              // everyone with their own watched state
    asking: string;                  // the profile the request comes from
}

// The language model behind the finder: one call reads the request, another ranks the movies that survive its filters
export interface FinderModel {
    interpret(request: string, vocabulary: LibraryVocabulary): Promise<MovieFilters>;
    rank(request: string, filters: MovieFilters, candidates: Candidate[]): Promise<Ranking>;
}

export interface FindResult {
    request: string;
    filters: MovieFilters;
    librarySize: number;
    candidateCount: number;
    results: RankedMovie[];
    note: string | null;
}

export class FinderUnavailableError extends Error {
    constructor() {
        super('Find a movie is not configured');
        this.name = 'FinderUnavailableError';
    }
}

export class FinderLimitError extends Error {
    constructor(readonly limit: number) {
        super(`The limit of ${limit} searches a day has been reached`);
        this.name = 'FinderLimitError';
    }
}

export const maxResults = 25;
// Movies this short are shorts, which stay out of results unless the request asks for them
const shortMaxMinutes = 40;
const topBilledActors = 6;
// Plot summaries help the ranking but multiply the size of the prompt, so only smaller candidate sets carry them
const summaryCandidateLimit = 600;
const summaryMaxLength = 240;

// Names compare without case, accents or punctuation, so "Robert De Niro" finds "Robert DeNiro"
const normalize = (value: string): string =>
    value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

const truncate = (text: string, length: number): string => (text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`);

export interface FilteredLibrary {
    candidates: Candidate[];
    librarySize: number;
    // People the request names who are credited on nothing in the library
    unknownPeople: string[];
}

interface LibraryMovie extends Candidate {
    allActors: string[];
    watchedByAll: boolean;           // by every one of the viewers
}

const loadMovies = (db: Db, libraryId: number, profileId: number | null): LibraryMovie[] | undefined => {
    const library = libraryItems(db, libraryId, null, profileId);
    if (!library || library.library.type !== 'movie') return undefined;
    const summaries = itemSummaries(db, libraryId);
    const name = (id: number) => library.people[id]?.name ?? '';
    return library.items.map(item => {
        const allActors = item.actors.map(name).filter(Boolean);
        return {
            id: item.id,
            title: item.title,
            year: item.year,
            genres: item.genres,
            minutes: item.durationMs ? Math.round(item.durationMs / 60000) || null : null,
            contentRating: item.contentRating,
            rating: item.rating,
            criticRating: item.criticRating,
            watched: item.watched,
            watchedByAll: item.watched,
            directors: item.directors.map(name).filter(Boolean),
            actors: allActors.slice(0, topBilledActors),
            allActors,
            summary: summaries.get(item.id) ?? null
        };
    });
};

// A movie with a value missing (no year, no length, no content rating) passes the filter on that value:
// the ranking model sees what is known and can judge the rest.
export const applyFilters = (movies: LibraryMovie[], filters: MovieFilters): Omit<FilteredLibrary, 'librarySize'> => {
    const set = (values: string[]) => new Set(values.map(normalize).filter(Boolean));
    const genres = set(filters.genres);
    const excludedGenres = set(filters.excludedGenres);
    const contentRatings = set(filters.contentRatings);
    const actors = [...set(filters.actors)];
    const directors = set(filters.directors);

    const knownActors = new Set(movies.flatMap(movie => movie.allActors.map(normalize)));
    const knownDirectors = new Set(movies.flatMap(movie => movie.directors.map(normalize)));
    // Every named actor must appear, so one unknown actor leaves nothing; directors are alternatives,
    // so they only leave nothing when none of them is known
    const unknownDirectors = filters.directors.filter(name => !knownDirectors.has(normalize(name)));
    const unknownPeople = [
        ...filters.actors.filter(name => !knownActors.has(normalize(name))),
        ...(unknownDirectors.length === filters.directors.length ? unknownDirectors : [])
    ];

    const candidates = movies.filter(movie => {
        const movieGenres = movie.genres.map(normalize);
        if (genres.size && !movieGenres.some(genre => genres.has(genre))) return false;
        if (movieGenres.some(genre => excludedGenres.has(genre))) return false;
        if (movie.year !== null) {
            if (filters.yearMin !== null && movie.year < filters.yearMin) return false;
            if (filters.yearMax !== null && movie.year > filters.yearMax) return false;
        }
        if (movie.minutes !== null) {
            if (!filters.includeShorts && movie.minutes <= shortMaxMinutes) return false;
            if (filters.minMinutes !== null && movie.minutes < filters.minMinutes) return false;
            if (filters.maxMinutes !== null && movie.minutes > filters.maxMinutes) return false;
        }
        if (filters.watched === 'watched' && !movie.watchedByAll) return false;
        if (filters.watched === 'unwatched' && movie.watched) return false;
        if (contentRatings.size && movie.contentRating !== null && !contentRatings.has(normalize(movie.contentRating))) return false;
        if (actors.length) {
            const cast = new Set(movie.allActors.map(normalize));
            if (!actors.every(actor => cast.has(actor))) return false;
        }
        if (directors.size && !movie.directors.some(director => directors.has(normalize(director)))) return false;
        return true;
    });

    const withSummaries = candidates.length <= summaryCandidateLimit;
    return {
        unknownPeople,
        candidates: candidates.map(({ allActors, watchedByAll, summary, ...movie }) => ({
            ...movie,
            summary: withSummaries && summary ? truncate(summary.replace(/\s+/g, ' ').trim(), summaryMaxLength) : null
        }))
    };
};

const sortedUnique = (values: (string | null)[]): string[] =>
    [...new Set(values.filter((value): value is string => !!value))].sort((a, b) => a.localeCompare(b));

// Finds movies in a library that fit a description in plain language
export class MovieFinder {
    private day = '';
    private searchesToday = 0;

    constructor(
        private readonly db: Db,
        private readonly model: FinderModel | undefined,
        private readonly profiles: Profiles,
        private readonly dailyLimit: number,
        private readonly log: FastifyBaseLogger
    ) {}

    get enabled(): boolean {
        return !!this.model;
    }

    // undefined when the library doesn't exist or isn't a movie library. profileId is who is asking, null for
    // the Plex server's owner: "seen" and "not seen" refer to their watched state unless the request names
    // other profiles.
    async find(libraryId: number, request: string, profileId: number | null = null): Promise<FindResult | undefined> {
        if (!this.model) throw new FinderUnavailableError();
        const movies = loadMovies(this.db, libraryId, profileId);
        if (!movies) return undefined;
        this.countSearch();

        const today = new Date().toISOString().slice(0, 10);
        const everyone = this.profiles.list();
        const asking = everyone.find(profile => profile.id === (profileId ?? 0)) ?? everyone[0];
        const interpreted = await this.model.interpret(request, {
            genres: sortedUnique(movies.flatMap(movie => movie.genres)),
            contentRatings: sortedUnique(movies.map(movie => movie.contentRating)),
            today,
            profiles: everyone.map(profile => profile.name),
            asking: asking.name
        });
        // Only profiles that exist count; naming nobody, or only the person asking, leaves the movies as loaded
        const wanted = new Set(interpreted.viewers.map(normalize));
        const named = everyone.filter(profile => wanted.has(normalize(profile.name)));
        const viewers = named.length === 1 && named[0].id === asking.id ? [] : named;
        const filters = { ...interpreted, viewers: viewers.map(profile => profile.name) };
        if (viewers.length) {
            const seen = viewers.map(profile => ({ name: profile.name, ids: watchedItemIds(this.db, libraryId, profile.id || null) }));
            for (const movie of movies) {
                const by = seen.filter(viewer => viewer.ids.has(movie.id)).map(viewer => viewer.name);
                movie.watched = by.length > 0;
                movie.watchedByAll = by.length === seen.length;
                if (seen.length > 1) movie.watchedBy = by;
            }
        }
        const { candidates, unknownPeople } = applyFilters(movies, filters);
        const base = { request, filters, librarySize: movies.length, candidateCount: candidates.length };

        if (unknownPeople.length) {
            return { ...base, candidateCount: 0, results: [], note: `Nobody named ${unknownPeople.join(' or ')} is credited in this library.` };
        }
        if (!candidates.length) {
            return { ...base, results: [], note: 'No movies in this library match those filters.' };
        }

        const ranking = await this.model.rank(request, filters, candidates);
        // Only movies that were offered, each once, in the order given
        const offered = new Set(candidates.map(candidate => candidate.id));
        const results: RankedMovie[] = [];
        for (const result of ranking.results) {
            if (!offered.delete(result.id)) continue;
            results.push({ id: result.id, reason: result.reason });
            if (results.length === maxResults) break;
        }
        this.log.info({ libraryId, candidates: candidates.length, results: results.length }, 'found movies');
        return { ...base, results, note: ranking.note };
    }

    // The app has no login, so a daily cap bounds what a search loop on the network could spend
    private countSearch(): void {
        const day = new Date().toDateString();
        if (day !== this.day) {
            this.day = day;
            this.searchesToday = 0;
        }
        if (this.dailyLimit > 0 && this.searchesToday >= this.dailyLimit) throw new FinderLimitError(this.dailyLimit);
        this.searchesToday++;
    }
}
