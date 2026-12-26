import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
    plexUrl: string;
    plexToken: string;
    // The server address handed to players, which fetch media from it themselves
    plexAdvertiseUrl: string;
    // Addresses of players to control directly, besides those the server lists
    plexPlayerUrls: string[];
    // What the account PLEX_TOKEN belongs to is called in the profile list
    plexOwnerName: string;
    // Other people on the Plex server, each with their own token and so their own watched state
    plexProfiles: { name: string; token: string }[];
    // Claude API key for Find a movie; the feature is off without one
    anthropicApiKey: string;
    findMovieModel: string;
    // Searches allowed per day; 0 for no limit
    findMovieDailyLimit: number;
    port: number;
    host: string;
    dataDir: string;
    publicDir: string;
    syncIntervalMinutes: number;
    logLevel: string;
}

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

const positiveNumber = (value: string | undefined, fallback: number, name: string): number => {
    if (value === undefined || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`${name} must be a non-negative number, got "${value}"`);
    }
    return parsed;
};

// "Alex=token,Sam=token" -> profiles. Messages name entries by position, so a token never ends up in a log.
// An entry with the owner's own token is the owner, who is always in the list, so it adds nothing.
const parseProfiles = (value: string | undefined, ownerName: string, ownerToken: string): { name: string; token: string }[] => {
    const entries = (value || '').split(',').map(entry => entry.trim()).filter(Boolean);
    const names = new Set([ownerName.toLowerCase()]);
    return entries.flatMap((entry, index) => {
        const separator = entry.indexOf('=');
        const name = entry.slice(0, Math.max(separator, 0)).trim();
        const token = entry.slice(separator + 1).trim();
        if (separator < 0 || !name || !token || name.length > 40) {
            throw new Error(`PLEX_PROFILES must be a comma-separated list of Name=token, with names of up to 40 characters; entry ${index + 1} is not`);
        }
        if (token === ownerToken) return [];
        if (names.has(name.toLowerCase())) {
            throw new Error(`PLEX_PROFILES has the name "${name}" more than once, or it is the owner's name (PLEX_OWNER_NAME)`);
        }
        names.add(name.toLowerCase());
        return [{ name, token }];
    });
};

// SERVER_IP / SERVER_TOKEN are the variable names Medialytics used, accepted so an existing .env keeps working
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
    const plexUrl = (env.PLEX_URL || env.SERVER_IP || '').replace(/\/+$/, '');
    const plexToken = env.PLEX_TOKEN || env.SERVER_TOKEN || '';
    if (!plexUrl || !plexToken) {
        throw new Error('PLEX_URL and PLEX_TOKEN must be set');
    }
    const plexPlayerUrls = (env.PLEX_PLAYERS || '').split(',').map(url => url.trim().replace(/\/+$/, '')).filter(Boolean);
    for (const url of plexPlayerUrls) {
        if (!/^https?:\/\/[^/]+$/.test(url)) {
            throw new Error(`PLEX_PLAYERS must be a comma-separated list of addresses like http://192.168.1.20:32500, got "${url}"`);
        }
    }
    const plexOwnerName = (env.PLEX_OWNER_NAME || '').trim() || 'Owner';
    return {
        plexUrl,
        plexToken,
        plexOwnerName,
        plexProfiles: parseProfiles(env.PLEX_PROFILES, plexOwnerName, plexToken),
        plexAdvertiseUrl: (env.PLEX_ADVERTISE_URL || plexUrl).replace(/\/+$/, ''),
        plexPlayerUrls,
        anthropicApiKey: env.ANTHROPIC_API_KEY || '',
        findMovieModel: env.FIND_MOVIE_MODEL || 'claude-opus-5-5',
        findMovieDailyLimit: positiveNumber(env.FIND_MOVIE_DAILY_LIMIT, 50, 'FIND_MOVIE_DAILY_LIMIT'),
        port: positiveNumber(env.PORT, 3000, 'PORT'),
        host: env.HOST || '0.0.0.0',
        dataDir: resolve(env.DATA_DIR || resolve(projectRoot, 'data')),
        publicDir: resolve(env.PUBLIC_DIR || resolve(projectRoot, 'public')),
        syncIntervalMinutes: positiveNumber(env.SYNC_INTERVAL_MINUTES, 15, 'SYNC_INTERVAL_MINUTES'),
        logLevel: env.LOG_LEVEL || 'info'
    };
};
