import Anthropic from '@anthropic-ai/sdk';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCompress from '@fastify/compress';
import type { Config } from './config.js';
import { schemaVersion, type Db } from './db/index.js';
import { PlexClient } from './plex/client.js';
import { PlayerService } from './plex/players.js';
import { ClaudeFinderModel } from './assistant/claude.js';
import { MovieFinder, type FinderModel } from './assistant/finder.js';
import { SyncService, type SyncOptions } from './sync/service.js';
import { Profiles } from './profiles.js';
import { registerApiRoutes } from './api/routes.js';
import { ImageCache } from './images/cache.js';
import { resolveVersion } from './version.js';

declare module 'fastify' {
    interface FastifyInstance {
        sync: SyncService;
    }
}

export interface AppDeps {
    config: Config;
    db: Db;
    plex?: PlexClient;
    syncOptions?: SyncOptions;
    // Stands in for the Claude API; by default it is used when an API key is configured
    finderModel?: FinderModel;
    version?: string;
}

export const buildApp = async ({ config, db, plex, syncOptions, finderModel, version = resolveVersion() }: AppDeps): Promise<FastifyInstance> => {
    const app = Fastify({ logger: { level: config.logLevel } });
    const plexClient = plex ?? new PlexClient({ url: config.plexUrl, token: config.plexToken });
    const profiles = new Profiles(db, config.plexOwnerName, config.plexProfiles, config.plexUrl);
    const sync = new SyncService(db, plexClient, app.log, { ...syncOptions, profiles: profiles.viewers });
    app.decorate('sync', sync);

    await app.register(fastifyCompress);

    app.get('/api/health', async () => ({
        status: 'ok',
        version,
        schemaVersion: schemaVersion(db)
    }));
    const images = new ImageCache(config.dataDir, db, plexClient, app.log);
    const players = new PlayerService(db, plexClient, { advertiseUrl: config.plexAdvertiseUrl, playerUrls: config.plexPlayerUrls }, app.log);
    const model = finderModel ?? (config.anthropicApiKey
        ? new ClaudeFinderModel(new Anthropic({ apiKey: config.anthropicApiKey }), config.findMovieModel, app.log)
        : undefined);
    const finder = new MovieFinder(db, model, profiles, config.findMovieDailyLimit, app.log);
    registerApiRoutes(app, { db, plex: plexClient, sync, images, players, finder, profiles, version });

    await app.register(fastifyStatic, { root: config.publicDir });

    return app;
};
