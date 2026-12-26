import type { PlexContainer, PlexDirectory, PlexItem, PlexPlayer } from './types.js';

export class PlexError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'PlexError';
    }
}

export interface PlexClientOptions {
    url: string;
    token: string;
    timeoutMs?: number;
}

// Identifies MediaData to Plex; Plex ties play queues and player commands to the controller that sent them
export const controllerHeaders = {
    'X-Plex-Client-Identifier': 'mediadata',
    'X-Plex-Device-Name': 'MediaData',
    'X-Plex-Product': 'MediaData'
};

// Remote-control requests answer quickly or not at all, so they don't wait as long as library listings
const controlTimeoutMs = 10_000;

interface RequestOptions {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    timeoutMs?: number;
}

// All access to Plex goes through here. The token is sent as a header, never in a URL that could be logged.
export class PlexClient {
    private readonly url: string;
    private readonly token: string;
    private readonly timeoutMs: number;

    constructor({ url, token, timeoutMs = 120_000 }: PlexClientOptions) {
        this.url = url.replace(/\/+$/, '');
        this.token = token;
        this.timeoutMs = timeoutMs;
    }

    private async request(path: string, accept: string, { method = 'GET', headers = {}, timeoutMs = this.timeoutMs }: RequestOptions = {}): Promise<Response> {
        let response: Response;
        try {
            response = await fetch(this.url + path, {
                method,
                headers: { Accept: accept, 'X-Plex-Token': this.token, ...headers },
                signal: AbortSignal.timeout(timeoutMs)
            });
        } catch (error) {
            throw new PlexError(`Could not reach Plex at ${this.url}: ${(error as Error).message}`);
        }
        if (!response.ok) {
            throw new PlexError(`Plex returned ${response.status} for ${path.split('?')[0]}`, response.status);
        }
        return response;
    }

    private async json<T>(path: string, options?: RequestOptions): Promise<T> {
        const response = await this.request(path, 'application/json', options);
        return (await response.json()) as T;
    }

    private control<T>(path: string, options: RequestOptions = {}): Promise<T> {
        return this.json<T>(path, { timeoutMs: controlTimeoutMs, ...options, headers: { ...controllerHeaders, ...options.headers } });
    }

    async libraries(): Promise<PlexDirectory[]> {
        const body = await this.json<PlexContainer<never>>('/library/sections');
        return body.MediaContainer?.Directory ?? [];
    }

    // Every item in a library. Plex truncates tag lists here (3 actors, 2 directors/genres...).
    async libraryItems(libraryKey: string): Promise<PlexItem[]> {
        const body = await this.json<PlexContainer<PlexItem>>(`/library/sections/${encodeURIComponent(libraryKey)}/all?includeGuids=1`);
        return body.MediaContainer?.Metadata ?? [];
    }

    // Every episode of a show. Tag lists are truncated here as in library listings.
    async episodes(showRatingKey: string): Promise<PlexItem[]> {
        const body = await this.json<PlexContainer<PlexItem>>(`/library/metadata/${encodeURIComponent(showRatingKey)}/allLeaves`);
        return body.MediaContainer?.Metadata ?? [];
    }

    // Full metadata (complete cast and crew) for several items in one request
    async metadata(ratingKeys: string[]): Promise<PlexItem[]> {
        if (ratingKeys.length === 0) return [];
        const keys = ratingKeys.map(encodeURIComponent).join(',');
        const body = await this.json<PlexContainer<PlexItem>>(`/library/metadata/${keys}?includeGuids=1`);
        return body.MediaContainer?.Metadata ?? [];
    }

    // Artwork resized by Plex's photo transcoder; source is a Plex path or an absolute image URL
    async transcodeImage(source: string, width: number, height: number): Promise<{ body: Buffer; contentType: string }> {
        const query = new URLSearchParams({
            url: source,
            width: String(width),
            height: String(height),
            minSize: '1',
            upscale: '0'
        });
        const response = await this.request(`/photo/:/transcode?${query}`, 'image/*');
        return {
            body: Buffer.from(await response.arrayBuffer()),
            contentType: response.headers.get('content-type') ?? 'image/jpeg'
        };
    }

    // Marks a title watched or unwatched for the account the token belongs to
    async setWatched(ratingKey: string, watched: boolean): Promise<void> {
        const query = new URLSearchParams({ identifier: 'com.plexapp.plugins.library', key: ratingKey });
        await this.request(`/:/${watched ? 'scrobble' : 'unscrobble'}?${query}`, '*/*', { timeoutMs: controlTimeoutMs });
    }

    // The server's id, which players use to recognise the server a command refers to
    async machineIdentifier(): Promise<string> {
        const body = await this.control<{ MediaContainer?: { machineIdentifier?: string } }>('/identity');
        const id = body.MediaContainer?.machineIdentifier;
        if (!id) throw new PlexError('Plex did not report its machine identifier');
        return id;
    }

    // Players that have announced themselves to the server and accept remote control
    async players(): Promise<PlexPlayer[]> {
        const body = await this.control<{ MediaContainer?: { Server?: PlexPlayer[] } }>('/clients');
        return body.MediaContainer?.Server ?? [];
    }

    // A queue holding one title, which a player is then told to play. Returns the queue's id.
    async createPlayQueue(machineIdentifier: string, ratingKey: string): Promise<number> {
        const query = new URLSearchParams({
            type: 'video',
            uri: `server://${machineIdentifier}/com.plexapp.plugins.library/library/metadata/${encodeURIComponent(ratingKey)}`,
            shuffle: '0',
            repeat: '0',
            continuous: '0',
            own: '1'
        });
        const body = await this.control<{ MediaContainer?: { playQueueID?: number } }>(`/playQueues?${query}`, { method: 'POST' });
        const id = body.MediaContainer?.playQueueID;
        if (id === undefined) throw new PlexError('Plex did not create a play queue');
        return id;
    }

    // A short-lived token a player can use to fetch media from the server, so the server's own token is never handed out
    async transientToken(): Promise<string | undefined> {
        const body = await this.control<{ MediaContainer?: { token?: string } }>('/security/token?type=delegation&scope=all');
        return body.MediaContainer?.token;
    }

    // Relays a remote-control command to a player the server knows
    async sendToPlayer(playerId: string, command: string, params: URLSearchParams): Promise<void> {
        await this.request(`/player/${command}?${params}`, '*/*', {
            headers: { ...controllerHeaders, 'X-Plex-Target-Client-Identifier': playerId },
            timeoutMs: controlTimeoutMs
        });
    }
}
