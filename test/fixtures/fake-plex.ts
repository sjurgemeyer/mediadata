// A small stand-in for Plex Media Server's JSON API, covering the endpoints MediaData uses.
// Used by the tests, and runnable on its own for manual testing:
//   npx tsx test/fixtures/fake-plex.ts [movies] [castSize] [port]
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

export interface FakeTag {
    tag: string;
    tagKey?: string;
    role?: string;
    thumb?: string;
}

export interface FakeItem {
    ratingKey: string;
    guid: string;
    title: string;
    titleSort?: string;
    year?: number;
    audienceRating?: number;
    rating?: number;
    contentRating?: string;
    duration?: number;
    studio?: string;
    summary?: string;
    childCount?: number;
    leafCount?: number;
    viewedLeafCount?: number;
    addedAt: number;
    updatedAt: number;
    lastViewedAt?: number;
    viewCount?: number;
    thumb?: string;
    art?: string;
    Guid?: { id: string }[];
    Genre: FakeTag[];
    Country: FakeTag[];
    Director: FakeTag[];
    Writer: FakeTag[];
    Role: FakeTag[];
}

export interface FakeEpisode {
    ratingKey: string;
    type: 'episode';
    grandparentRatingKey: string;
    title: string;
    parentIndex: number;
    index: number;
    originallyAvailableAt: string;
    duration: number;
    addedAt: number;
    updatedAt: number;
    lastViewedAt?: number;
    viewCount?: number;
    Director: FakeTag[];
    Writer: FakeTag[];
    Role: FakeTag[];
}

export interface FakeLibrary {
    key: string;
    title: string;
    type: 'movie' | 'show';
    items: FakeItem[];
}

export interface FakePlexOptions {
    movies?: number;
    shows?: number;
    castSize?: number;
    token?: string;
    seed?: number;
}

// Deterministic pseudo-random numbers so test data is stable between runs
const createRandom = (seed: number) => {
    let state = seed >>> 0;
    const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
    return {
        next,
        int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
        pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)],
        sample: <T>(list: T[], count: number): T[] => {
            const copy = list.slice();
            const out: T[] = [];
            while (out.length < count && copy.length) {
                out.push(copy.splice(Math.floor(next() * copy.length), 1)[0]);
            }
            return out;
        }
    };
};

const firstNames = ['Alex', 'Jamie', 'Chris', 'Taylor', 'Jordan', 'Morgan', 'Casey', 'Riley', 'Sam', 'Drew', 'Avery', 'Quinn', 'Harper', 'Rowan', 'Emery', 'Parker', 'Reese', 'Skyler', 'Logan', 'Blake'];
const lastNames = ['Smith', 'Lee', 'Park', 'Brown', 'Kim', 'Diaz', 'Wu', 'Chen', 'Ortiz', 'Patel', 'Nguyen', 'Garcia', 'Khan', 'Rossi', 'Novak', 'Silva', 'Haas', 'Okafor', 'Larsen', 'Moreau'];
const genres = ['Action', 'Comedy', 'Drama', 'Horror', 'Sci-Fi', 'Thriller', 'Romance', 'Animation', 'Documentary', 'Fantasy', 'Crime', 'Mystery'];
const countries = ['United States of America', 'United Kingdom', 'France', 'Japan', 'Canada', 'Germany', 'South Korea', 'Italy'];
const studios = ['Warner Bros.', 'Universal', 'Paramount', 'A24', 'Pixar', 'Lionsgate', 'Focus Features', 'Sony'];
const contentRatings = ['G', 'PG', 'PG-13', 'R', 'NR'];
// Every 15th movie is a short (8-37 minutes), drawn from the same random length so other data is unchanged
const movieMinutes = (minutes: number, key: string): number => (Number(key) % 15 === 0 ? 8 + (minutes % 30) : minutes);

// A small solid-colour PNG for an image URL; the colour comes from the URL, so different images look different
export const fakeImage = (source: string): Buffer => {
    const [r, g, b] = createHash('sha1').update(source).digest();
    const width = 2;
    const height = 3;
    const chunk = (type: string, data: Buffer) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // truecolour RGB
    const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
    const pixels = Buffer.concat(Array.from({ length: height }, () => row));
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(pixels)),
        chunk('IEND', Buffer.alloc(0))
    ]);
};

export interface FakePlayerInfo {
    name: string;
    machineIdentifier: string;
    product: string;
    deviceClass: string;
    protocolCapabilities: string;
}

// A remote-control command as a player received it
export interface FakeCommand {
    path: string;
    target: string | undefined;                // X-Plex-Target-Client-Identifier
    token: string | undefined;                 // X-Plex-Token header, which only the server should ever be sent
    params: Record<string, string>;
}

const recordCommand = (request: IncomingMessage, url: URL): FakeCommand => ({
    path: url.pathname,
    target: request.headers['x-plex-target-client-identifier'] as string | undefined,
    token: request.headers['x-plex-token'] as string | undefined,
    params: Object.fromEntries(url.searchParams)
});

// A Plex player reached at its own address: it describes itself in XML and records the commands it is sent
export class FakePlayer {
    readonly commands: FakeCommand[] = [];
    private server?: Server;

    constructor(readonly info: FakePlayerInfo) {}

    get url(): string {
        if (!this.server) throw new Error('FakePlayer is not listening');
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    async listen(): Promise<string> {
        this.server = createServer((request, response) => {
            const url = new URL(request.url ?? '/', 'http://fake-player');
            if (url.pathname === '/resources') {
                const { name, ...rest } = this.info;
                const attributes = Object.entries({ title: name, ...rest })
                    .map(([key, value]) => `${key}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join(' ');
                response.writeHead(200, { 'Content-Type': 'text/xml' });
                return response.end(`<?xml version="1.0" encoding="UTF-8"?>\n<MediaContainer size="1"><Player ${attributes}/></MediaContainer>`);
            }
            if (url.pathname.startsWith('/player/')) {
                this.commands.push(recordCommand(request, url));
                response.writeHead(200, { 'Content-Type': 'text/xml' });
                return response.end('<Response code="200" status="OK"/>');
            }
            response.writeHead(404);
            response.end();
        });
        await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
        return this.url;
    }

    async close(): Promise<void> {
        if (!this.server) return;
        await new Promise<void>(resolve => this.server!.close(() => resolve()));
        this.server = undefined;
    }
}

// Someone besides the owner: what they have watched (movie and episode ratingKeys) and which libraries they can't see
export interface FakeUser {
    watched: Set<string>;
    hiddenLibraries: Set<string>;
}

const userViewedAt = 1_750_000_000;

export class FakePlex {
    readonly token: string;
    // Other accounts by token; listings they request carry their own watched state
    readonly users = new Map<string, FakeUser>();
    readonly machineIdentifier = 'fake-plex-server';
    readonly libraries: FakeLibrary[];
    readonly requests: string[] = [];
    // Players the server lists under /clients; the last can be seen but not told what to play
    readonly players: FakePlayerInfo[] = [
        { name: 'Living Room TV', machineIdentifier: 'fake-player-tv', product: 'Plex for Apple TV', deviceClass: 'stb', protocolCapabilities: 'timeline,playback,navigation,playqueues' },
        { name: 'Bedroom', machineIdentifier: 'fake-player-bedroom', product: 'Plex for Roku', deviceClass: 'stb', protocolCapabilities: 'timeline,playback,navigation' },
        { name: 'Hallway Display', machineIdentifier: 'fake-player-display', product: 'Plex Dash', deviceClass: 'tablet', protocolCapabilities: 'timeline' }
    ];
    // Commands relayed to listed players, and the play queues created for them (queue id -> uri)
    readonly commands: FakeCommand[] = [];
    readonly playQueues = new Map<number, string>();
    // The token each play queue was created with
    readonly playQueueTokens = new Map<number, string>();
    // What the owner gets from /security/token; another account gets "transient-<its token>"
    readonly transientToken = 'transient-token';
    // Episodes by show ratingKey
    readonly episodes = new Map<string, FakeEpisode[]>();
    // Called before each response; return a status code to fail the request instead
    failRequest: (path: string, token?: string) => number | undefined = () => undefined;
    private server?: Server;
    private nextKey = 1000;
    private readonly random;
    private readonly people: FakeTag[];
    private readonly castSize: number;

    constructor({ movies = 60, shows = 10, castSize = 12, token = 'test-token', seed = 7 }: FakePlexOptions = {}) {
        this.token = token;
        this.castSize = castSize;
        this.random = createRandom(seed);
        const names = firstNames.flatMap(first => lastNames.map(last => `${first} ${last}`));
        this.people = names.map((name, index) => ({
            tag: name,
            tagKey: `person-${index}`,
            thumb: `https://metadata-static.plex.tv/people/person-${index}.jpg`
        }));
        this.libraries = [
            { key: '1', title: 'Movies', type: 'movie', items: Array.from({ length: movies }, () => this.createItem('movie')) },
            { key: '2', title: 'TV Shows', type: 'show', items: Array.from({ length: shows }, () => this.createItem('show')) }
        ];
    }

    createItem(type: 'movie' | 'show'): FakeItem {
        const r = this.random;
        const key = String(this.nextKey++);
        const year = r.int(1955, 2025);
        const addedAt = 1_600_000_000 + r.int(0, 150_000_000);
        const cast = r.sample(this.people.slice(0, 150), 3).concat(r.sample(this.people, this.castSize - 3));
        const item: FakeItem = {
            ratingKey: key,
            guid: `plex://${type}/${key}`,
            title: `${type === 'movie' ? 'Movie' : 'Show'} ${key}`,
            year,
            audienceRating: Math.round(r.int(30, 98)) / 10,
            contentRating: r.pick(contentRatings),
            duration: (type === 'movie' ? movieMinutes(r.int(80, 180), key) : r.pick([22, 44, 58])) * 60_000,
            studio: r.pick(studios),
            summary: `Summary of ${key}`,
            addedAt,
            updatedAt: addedAt,
            thumb: `/library/metadata/${key}/thumb/${addedAt}`,
            art: `/library/metadata/${key}/art/${addedAt}`,
            Guid: [{ id: `imdb://tt${String(1_000_000 + Number(key)).padStart(7, '0')}` }, { id: `tmdb://${Number(key) + 500}` }],
            Genre: r.sample(genres, 2).map(tag => ({ tag })),
            Country: [{ tag: r.pick(countries) }],
            Director: [{ ...r.pick(this.people.slice(0, 60)) }],
            Writer: r.sample(this.people.slice(0, 60), 2).map(person => ({ ...person })),
            Role: cast.map((person, index) => ({ ...person, role: `Character ${index + 1}` }))
        };
        if (r.next() < 0.8) item.rating = Math.round(r.int(20, 100)) / 10;
        if (r.next() < 0.45) {
            item.lastViewedAt = addedAt + 1000;
            item.viewCount = 1;
        }
        if (type === 'show') {
            // Plex keeps TV directors and writers on episodes, not on the show
            item.Director = [];
            item.Writer = [];
            item.childCount = r.int(1, 8);
            this.episodes.set(key, this.createEpisodes(item));
            this.syncShowCounts(item);
        }
        return item;
    }

    // Ten episodes a season. A few series regulars, one of a handful of directors and writers, and the odd
    // guest star appear on each episode. Seeded by the show so episodes don't shift other generated data.
    private createEpisodes(show: FakeItem): FakeEpisode[] {
        const r = createRandom(Number(show.ratingKey) * 7919);
        const regulars = show.Role.slice(0, 4);
        const directors = r.sample(this.people.slice(60, 120), 3);
        const writers = r.sample(this.people.slice(60, 120), 3);
        const watchedCount = show.lastViewedAt ? r.int(1, show.childCount! * 10) : 0;
        const episodes: FakeEpisode[] = [];
        for (let season = 1; season <= show.childCount!; season++) {
            for (let number = 1; number <= 10; number++) {
                const key = `${show.ratingKey}-${season}-${number}`;
                const guests = r.next() < 0.5 ? [r.pick(this.people.slice(120))] : [];
                const episode: FakeEpisode = {
                    ratingKey: key,
                    type: 'episode',
                    grandparentRatingKey: show.ratingKey,
                    title: `Episode ${number}`,
                    parentIndex: season,
                    index: number,
                    originallyAvailableAt: `${show.year! + season - 1}-${String(number).padStart(2, '0')}-15`,
                    duration: show.duration!,
                    addedAt: show.addedAt,
                    updatedAt: show.addedAt,
                    Director: [{ ...r.pick(directors) }],
                    Writer: [{ ...r.pick(writers) }],
                    Role: regulars.filter(() => r.next() < 0.85).concat(guests.map(guest => ({ ...guest, role: `Guest ${number}` })))
                };
                if (episodes.length < watchedCount) {
                    episode.viewCount = 1;
                    episode.lastViewedAt = show.lastViewedAt!;
                }
                episodes.push(episode);
            }
        }
        return episodes;
    }

    // Recomputes a show's episode and watched counts after its episodes change
    syncShowCounts(show: FakeItem): void {
        const episodes = this.episodes.get(show.ratingKey) ?? [];
        show.leafCount = episodes.length;
        show.viewedLeafCount = episodes.filter(episode => episode.viewCount).length;
    }

    library(key: string): FakeLibrary {
        const library = this.libraries.find(candidate => candidate.key === key);
        if (!library) throw new Error(`No library ${key}`);
        return library;
    }

    addUser(token: string, watched: string[] = []): FakeUser {
        const user = { watched: new Set(watched), hiddenLibraries: new Set<string>() };
        this.users.set(token, user);
        return user;
    }

    // A title or episode as a user sees it: the owner's watched state replaced by their own
    private asUser<T extends FakeItem | FakeEpisode>(item: T, user: FakeUser): T {
        const copy: T & { viewedLeafCount?: number } = { ...item };
        delete copy.viewCount;
        delete copy.lastViewedAt;
        const episodes = this.episodes.get(item.ratingKey);
        if (episodes) {
            copy.viewedLeafCount = episodes.filter(episode => user.watched.has(episode.ratingKey)).length;
            if (copy.viewedLeafCount) copy.lastViewedAt = userViewedAt;
        } else if (user.watched.has(item.ratingKey)) {
            copy.viewCount = 1;
            copy.lastViewedAt = userViewedAt;
        }
        return copy;
    }

    // Simulates a metadata edit in Plex
    touch(item: FakeItem, changes: Partial<FakeItem> = {}): void {
        Object.assign(item, changes);
        item.updatedAt += 100;
    }

    get url(): string {
        if (!this.server) throw new Error('FakePlex is not listening');
        const { port } = this.server.address() as AddressInfo;
        return `http://127.0.0.1:${port}`;
    }

    async listen(port = 0): Promise<string> {
        this.server = createServer((request, response) => this.handle(request, response));
        await new Promise<void>(resolve => this.server!.listen(port, '0.0.0.0', resolve));
        return this.url;
    }

    async close(): Promise<void> {
        if (!this.server) return;
        await new Promise<void>(resolve => this.server!.close(() => resolve()));
        this.server = undefined;
    }

    // The library listing truncates tag lists the way Plex does, and only includes external ids when asked
    private listingItem(item: FakeItem, includeGuids: boolean) {
        const { Guid, ...rest } = item;
        return {
            ...rest,
            ...(includeGuids && Guid ? { Guid } : {}),
            Genre: item.Genre.slice(0, 2),
            Country: item.Country.slice(0, 2),
            Director: item.Director.slice(0, 2).map(({ tag }) => ({ tag })),
            Writer: item.Writer.slice(0, 2).map(({ tag }) => ({ tag })),
            Role: item.Role.slice(0, 3).map(({ tag }) => ({ tag }))
        };
    }

    private send(response: ServerResponse, status: number, body: unknown, contentType = 'application/json') {
        response.writeHead(status, { 'Content-Type': contentType, 'Access-Control-Allow-Origin': '*' });
        response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }

    private handle(request: IncomingMessage, response: ServerResponse) {
        const url = new URL(request.url ?? '/', 'http://fake-plex');
        this.requests.push(url.pathname + url.search);
        const token = String(request.headers['x-plex-token'] ?? url.searchParams.get('X-Plex-Token'));
        const user = this.users.get(token);
        if (token !== this.token && !user) {
            return this.send(response, 401, { error: 'unauthorized' });
        }
        const failure = this.failRequest(url.pathname, token);
        if (failure) {
            return this.send(response, failure, { error: 'injected failure' });
        }
        const includeGuids = url.searchParams.get('includeGuids') === '1';
        const path = url.pathname;

        if (path === '/library/sections') {
            return this.send(response, 200, {
                MediaContainer: { Directory: this.libraries.filter(({ key }) => !user?.hiddenLibraries.has(key)).map(({ key, title, type }) => ({ key, title, type })) }
            });
        }
        let match = path.match(/^\/library\/sections\/([^/]+)\/all$/);
        if (match) {
            const library = this.libraries.find(candidate => candidate.key === match![1]);
            if (!library || user?.hiddenLibraries.has(library.key)) return this.send(response, 404, {});
            return this.send(response, 200, {
                MediaContainer: { size: library.items.length, viewGroup: library.type, Metadata: library.items.map(item => this.listingItem(user ? this.asUser(item, user) : item, includeGuids)) }
            });
        }
        match = path.match(/^\/library\/sections\/([^/]+)\/collections$/);
        if (match) {
            return this.send(response, 200, { MediaContainer: { size: 0 } });
        }
        match = path.match(/^\/library\/metadata\/([^/]+)\/allLeaves$/);
        if (match) {
            const episodes = this.episodes.get(match[1]);
            if (!episodes) return this.send(response, 404, {});
            // Listings truncate tags the way Plex does
            return this.send(response, 200, {
                MediaContainer: {
                    size: episodes.length,
                    Metadata: episodes.map(episode => ({
                        ...(user ? this.asUser(episode, user) : episode),
                        Director: episode.Director.slice(0, 1).map(({ tag }) => ({ tag })),
                        Writer: episode.Writer.slice(0, 1).map(({ tag }) => ({ tag })),
                        Role: []
                    }))
                }
            });
        }
        match = path.match(/^\/library\/metadata\/([^/]+)$/);
        if (match) {
            const keys = match[1].split(',');
            const all: (FakeItem | FakeEpisode)[] = [...this.libraries.flatMap(library => library.items), ...[...this.episodes.values()].flat()];
            const items = keys.map(key => all.find(item => item.ratingKey === key)).filter((item): item is FakeItem | FakeEpisode => !!item);
            return this.send(response, 200, {
                MediaContainer: {
                    size: items.length,
                    Metadata: items.map(item => {
                        const { Guid, ...rest } = item as FakeItem;
                        return { ...rest, ...(includeGuids && Guid ? { Guid } : {}) };
                    })
                }
            });
        }
        // Marking watched or unwatched changes the state of whoever asked
        match = path.match(/^\/:\/(scrobble|unscrobble)$/);
        if (match) {
            const key = url.searchParams.get('key') ?? '';
            const watched = match[1] === 'scrobble';
            if (user) {
                if (watched) user.watched.add(key);
                else user.watched.delete(key);
            } else {
                const item = this.libraries.flatMap(library => library.items).find(candidate => candidate.ratingKey === key);
                if (!item) return this.send(response, 404, {});
                if (watched) Object.assign(item, { viewCount: (item.viewCount ?? 0) + 1, lastViewedAt: userViewedAt });
                else {
                    delete item.viewCount;
                    delete item.lastViewedAt;
                }
            }
            return this.send(response, 200, {});
        }
        if (path === '/identity') {
            return this.send(response, 200, { MediaContainer: { machineIdentifier: this.machineIdentifier } });
        }
        if (path === '/clients') {
            return this.send(response, 200, { MediaContainer: { size: this.players.length, Server: this.players } });
        }
        if (path === '/playQueues' && request.method === 'POST') {
            const id = 500 + this.playQueues.size;
            this.playQueues.set(id, url.searchParams.get('uri') ?? '');
            this.playQueueTokens.set(id, token);
            return this.send(response, 200, { MediaContainer: { playQueueID: id } });
        }
        if (path === '/security/token') {
            return this.send(response, 200, { MediaContainer: { token: user ? `transient-${token}` : this.transientToken } });
        }
        // The server relays commands only to players it lists
        if (path.startsWith('/player/')) {
            const command = recordCommand(request, url);
            if (!this.players.some(player => player.machineIdentifier === command.target)) return this.send(response, 404, {});
            this.commands.push(command);
            return this.send(response, 200, Buffer.from('<Response code="200" status="OK"/>'), 'text/xml');
        }
        if (path === '/photo/:/transcode') {
            const source = url.searchParams.get('url');
            return source ? this.send(response, 200, fakeImage(source), 'image/png') : this.send(response, 400, { error: 'url required' });
        }
        return this.send(response, 404, { error: 'not found' });
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const [movies = '180', castSize = '12', port = '32499'] = process.argv.slice(2);
    const plex = new FakePlex({ movies: Number(movies), castSize: Number(castSize) });
    plex.listen(Number(port)).then(url => console.log(`Fake Plex listening on ${url} (token: ${plex.token})`));
}
