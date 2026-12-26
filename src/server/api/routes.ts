import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Db } from '../db/index.js';
import { itemDetail, itemRatingKey, itemSource, libraryItems, listLibraries, personDetail, setItemWatched } from '../db/queries.js';
import type { PlexClient } from '../plex/client.js';
import { imageWidths, type ImageCache } from '../images/cache.js';
import { PlayerNotFoundError, type PlayerService } from '../plex/players.js';
import { describeClaudeError } from '../assistant/claude.js';
import { FinderLimitError, FinderUnavailableError, type MovieFinder } from '../assistant/finder.js';
import type { SyncService } from '../sync/service.js';
import type { Profiles } from '../profiles.js';

export interface ApiDeps {
    db: Db;
    plex: PlexClient;
    sync: SyncService;
    images: ImageCache;
    players: PlayerService;
    finder: MovieFinder;
    profiles: Profiles;
    version: string;
}

const idParam = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'integer', minimum: 1 } }
} as const;

// Whose watched state a response carries; left out or 0 for the Plex server's owner
const profileProperty = { type: 'integer', minimum: 0 } as const;
const profileQuery = { type: 'object', properties: { profile: profileProperty } } as const;

// Distinguishes this process's data versions from a previous run's, since the counter restarts at 0
const bootId = randomUUID().slice(0, 8);

export const registerApiRoutes = (app: FastifyInstance, { db, plex, sync, images, players, finder, profiles, version }: ApiDeps): void => {
    // The profile id for queries: null for the owner, undefined (after answering 400) for one that isn't configured
    const profileFor = (profile: number | undefined, reply: FastifyReply): number | null | undefined => {
        if (!profile) return null;
        if (profiles.has(profile)) return profile;
        reply.code(400).send({ error: 'Unknown profile' });
        return undefined;
    };

    app.get('/api/libraries', async () => ({
        version,
        libraries: listLibraries(db),
        // The owner first; a list of one means there is nothing to choose
        profiles: profiles.list(),
        sync: sync.status(),
        // Whether the server can answer Find a movie requests
        findMovie: finder.enabled
    }));

    // The whole library in one response. Browsers revalidate with the ETag, which changes whenever a sync writes data.
    app.get<{ Params: { id: number }; Querystring: { profile?: number } }>('/api/libraries/:id/items', { schema: { params: idParam, querystring: profileQuery } }, async (request, reply) => {
        const profileId = profileFor(request.query.profile, reply);
        if (profileId === undefined) return reply;
        const etag = `W/"${bootId}-${sync.dataVersion()}-${request.params.id}-${profileId ?? 0}"`;
        reply.header('Cache-Control', 'no-cache').header('ETag', etag);
        if (request.headers['if-none-match'] === etag) {
            return reply.code(304).send();
        }
        const result = libraryItems(db, request.params.id, null, profileId);
        if (!result) return reply.code(404).send({ error: 'Library not found' });
        return { ...result, sync: sync.status() };
    });

    app.get<{ Params: { id: number }; Querystring: { profile?: number } }>('/api/items/:id', { schema: { params: idParam, querystring: profileQuery } }, async (request, reply) => {
        const profileId = profileFor(request.query.profile, reply);
        if (profileId === undefined) return reply;
        const item = itemDetail(db, request.params.id, profileId);
        return item ?? reply.code(404).send({ error: 'Item not found' });
    });

    app.get<{ Params: { id: number }; Querystring: { profile?: number } }>('/api/people/:id', { schema: { params: idParam, querystring: profileQuery } }, async (request, reply) => {
        const profileId = profileFor(request.query.profile, reply);
        if (profileId === undefined) return reply;
        const person = personDetail(db, request.params.id, profileId);
        return person ?? reply.code(404).send({ error: 'Person not found' });
    });

    // Starts a sync in the background; ?full=1 re-fetches every title's credits
    app.post<{ Querystring: { full?: string } }>('/api/sync', async (request, reply) => {
        const full = request.query.full === '1' || request.query.full === 'true';
        const alreadyRunning = sync.isRunning();
        void sync.run({ full });
        return reply.code(202).send({ started: !alreadyRunning, status: sync.status() });
    });

    app.get('/api/sync/status', async () => sync.status());

    // Artwork resized by Plex and cached on disk. URLs that carry a version (?v=) change whenever the
    // artwork does, so browsers may keep them forever; unversioned URLs are cached for a day.
    app.get<{ Params: { kind: 'poster' | 'person'; id: number }; Querystring: { w?: number; v?: string } }>('/api/images/:kind/:id', {
        schema: {
            params: {
                type: 'object',
                required: ['kind', 'id'],
                properties: { kind: { type: 'string', enum: ['poster', 'person'] }, id: { type: 'integer', minimum: 1 } }
            },
            querystring: {
                type: 'object',
                properties: { w: { type: 'integer', minimum: 1, maximum: imageWidths[imageWidths.length - 1] }, v: { type: 'string', maxLength: 64 } }
            }
        }
    }, async (request, reply) => {
        const image = await images.get(request.params.kind, request.params.id, request.query.w ?? 160);
        if (!image) return reply.code(404).send({ error: 'Image not found' });
        reply
            .type(image.contentType)
            .header('Cache-Control', request.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=86400');
        return reply.send(createReadStream(image.path));
    });

    // Plex players seen so far, each marked with whether it can be told what to play right now. Failures are logged in full; the browser gets a message
    // without the Plex or player addresses.
    app.get('/api/players', async (request, reply) => {
        try {
            return { players: await players.list() };
        } catch (error) {
            request.log.warn({ error: (error as Error).message }, 'could not list players');
            return reply.code(502).send({ error: 'Could not get the list of players from Plex' });
        }
    });

    // Starts a title on a player, as the profile when one is given so it lands in that person's watch history.
    // asOwner tells the page when Plex refused that and the owner's access was used instead.
    // The JSON body keeps other sites from triggering playback with a plain form post.
    app.post<{ Params: { id: number }; Body: { playerId: string; profile?: number } }>('/api/items/:id/play', {
        schema: {
            params: idParam,
            body: {
                type: 'object',
                required: ['playerId'],
                properties: { playerId: { type: 'string', minLength: 1, maxLength: 200 }, profile: profileProperty }
            }
        }
    }, async (request, reply) => {
        const profileId = profileFor(request.body.profile, reply);
        if (profileId === undefined) return reply;
        const viewer = profileId === null ? undefined : profiles.viewer(profileId);
        const ratingKey = itemRatingKey(db, request.params.id);
        if (!ratingKey) return reply.code(404).send({ error: 'Item not found' });
        try {
            const { player, asViewer } = await players.play(request.body.playerId, ratingKey, viewer);
            return { player, asOwner: !!viewer && !asViewer };
        } catch (error) {
            if (error instanceof PlayerNotFoundError) {
                return reply.code(404).send({ error: 'That player is not available right now; it may be off or asleep' });
            }
            request.log.warn({ error: (error as Error).message }, 'could not start playback');
            return reply.code(502).send({ error: 'The player did not accept the command' });
        }
    });

    // Marks a movie watched or unwatched in Plex, for the profile when one is given, and records it here so the
    // page shows it without waiting for a sync. The JSON body keeps other sites from doing this with a plain form post.
    app.post<{ Params: { id: number }; Body: { watched: boolean; profile?: number } }>('/api/items/:id/watched', {
        schema: {
            params: idParam,
            body: {
                type: 'object',
                required: ['watched'],
                properties: { watched: { type: 'boolean' }, profile: profileProperty }
            }
        }
    }, async (request, reply) => {
        const profileId = profileFor(request.body.profile, reply);
        if (profileId === undefined) return reply;
        const item = itemSource(db, request.params.id);
        if (!item) return reply.code(404).send({ error: 'Item not found' });
        if (item.libraryType !== 'movie') return reply.code(400).send({ error: 'Only movies can be marked watched here' });
        const { watched } = request.body;
        try {
            await (profileId === null ? plex : profiles.viewer(profileId)!.plex).setWatched(item.ratingKey, watched);
        } catch (error) {
            request.log.warn({ error: (error as Error).message }, 'could not change watched state');
            return reply.code(502).send({ error: 'Plex did not accept the change' });
        }
        setItemWatched(db, request.params.id, profileId, watched);
        sync.dataChanged();
        return { watched };
    });

    // Movies in a library that fit a description in plain language, ranked by Claude. The JSON body keeps
    // other sites from spending API credit with a plain form post.
    app.post<{ Params: { id: number }; Body: { request: string; profile?: number } }>('/api/libraries/:id/find', {
        schema: {
            params: idParam,
            body: {
                type: 'object',
                required: ['request'],
                properties: { request: { type: 'string', minLength: 3, maxLength: 1000 }, profile: profileProperty }
            }
        }
    }, async (request, reply) => {
        const profileId = profileFor(request.body.profile, reply);
        if (profileId === undefined) return reply;
        try {
            const result = await finder.find(request.params.id, request.body.request.trim(), profileId);
            return result ?? reply.code(404).send({ error: 'Movie library not found' });
        } catch (error) {
            if (error instanceof FinderUnavailableError) {
                return reply.code(503).send({ error: 'Find a movie needs a Claude API key on the server (ANTHROPIC_API_KEY)' });
            }
            if (error instanceof FinderLimitError) {
                return reply.code(429).send({ error: `That's ${error.limit} searches today, the limit. Try again tomorrow.` });
            }
            request.log.warn({ error: (error as Error).message }, 'find a movie failed');
            return reply.code(502).send({ error: describeClaudeError(error) });
        }
    });
};
