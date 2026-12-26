import type { FastifyBaseLogger } from 'fastify';
import { controllerHeaders, PlexError, type PlexClient } from './client.js';
import type { PlexPlayer } from './types.js';

export interface Player {
    id: string;
    name: string;
    product: string | null;
    deviceClass: string | null;
}

// A player with a url is sent commands directly; one without is reached through the Plex server
interface ReachablePlayer extends Player {
    url?: string;
}

export interface PlayerServiceOptions {
    // The server address players are told to fetch media from
    advertiseUrl: string;
    // Players to control directly at these addresses, whether or not the server lists them
    playerUrls: string[];
}

export class PlayerNotFoundError extends Error {
    constructor() {
        super('Player not found');
        this.name = 'PlayerNotFoundError';
    }
}

// A player that is switched off shouldn't hold up the list of the others
const describeTimeoutMs = 3_000;
const commandTimeoutMs = 10_000;

const xmlEntities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decodeXml = (value: string): string =>
    value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, code: string) => {
        if (code[0] !== '#') return xmlEntities[code.toLowerCase()] ?? entity;
        const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(point) ? String.fromCodePoint(point) : entity;
    });

// Players describe themselves in XML (<Player title="..." machineIdentifier="..."/>); a few answer in JSON
export const parsePlayerDescription = (body: string): PlexPlayer | undefined => {
    try {
        const player = (JSON.parse(body) as { MediaContainer?: { Player?: PlexPlayer | PlexPlayer[] } }).MediaContainer?.Player;
        return Array.isArray(player) ? player[0] : player;
    } catch {
        const element = /<Player\b([^>]*)>/.exec(body);
        if (!element) return undefined;
        return Object.fromEntries([...element[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decodeXml(value)]));
    }
};

const toPlayer = (source: PlexPlayer, url?: string): ReachablePlayer | undefined => {
    if (!source.machineIdentifier) return undefined;
    return {
        id: source.machineIdentifier,
        name: source.name || source.title || source.product || 'Plex player',
        product: source.product ?? null,
        deviceClass: source.deviceClass ?? null,
        ...(url ? { url } : {})
    };
};

const canPlay = (source: PlexPlayer): boolean => (source.protocolCapabilities ?? '').split(',').includes('playback');

// Finds Plex players and tells them what to play. Players come from the Plex server's own list and from
// addresses in the configuration, for players the server doesn't list.
export class PlayerService {
    private commandId = 0;
    private serverId?: string;

    constructor(
        private readonly plex: PlexClient,
        private readonly options: PlayerServiceOptions,
        private readonly log: FastifyBaseLogger
    ) {}

    async list(): Promise<Player[]> {
        return (await this.discover()).map(({ url, ...player }) => player);
    }

    // Starts a title from the beginning on a player and returns that player
    async play(playerId: string, ratingKey: string): Promise<Player> {
        const found = (await this.discover()).find(candidate => candidate.id === playerId);
        if (!found) throw new PlayerNotFoundError();
        const { url, ...player } = found;

        this.serverId ??= await this.plex.machineIdentifier();
        const queueId = await this.plex.createPlayQueue(this.serverId, ratingKey);
        const token = await this.plex.transientToken().catch(() => undefined);
        const server = new URL(this.options.advertiseUrl);
        const params = new URLSearchParams({
            providerIdentifier: 'com.plexapp.plugins.library',
            machineIdentifier: this.serverId,
            protocol: server.protocol.replace(':', ''),
            address: server.hostname,
            port: server.port || (server.protocol === 'https:' ? '443' : '80'),
            key: `/library/metadata/${ratingKey}`,
            containerKey: `/playQueues/${queueId}?window=100&own=1`,
            type: 'video',
            offset: '0',
            commandID: String(++this.commandId),
            ...(token ? { token } : {})
        });

        if (url) {
            await this.sendDirect(url, player.id, 'playback/playMedia', params);
        } else {
            await this.plex.sendToPlayer(player.id, 'playback/playMedia', params);
        }
        this.log.info({ player: player.name, ratingKey }, 'started playback');
        return player;
    }

    private async discover(): Promise<ReachablePlayer[]> {
        const [configured, listed] = await Promise.all([
            Promise.all(this.options.playerUrls.map(url => this.describe(url))),
            this.plex.players()
        ]);
        const players = new Map<string, ReachablePlayer>();
        // A configured address wins over the server's listing of the same player
        for (const player of configured) {
            if (player) players.set(player.id, player);
        }
        for (const source of listed) {
            const player = canPlay(source) ? toPlayer(source) : undefined;
            if (player && !players.has(player.id)) players.set(player.id, player);
        }
        return [...players.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    // Asks a player at a configured address who it is; a player that is off or asleep is left out
    private async describe(url: string): Promise<ReachablePlayer | undefined> {
        try {
            const response = await fetch(`${url}/resources`, {
                headers: { Accept: 'application/json', ...controllerHeaders },
                signal: AbortSignal.timeout(describeTimeoutMs)
            });
            if (!response.ok) throw new Error(`status ${response.status}`);
            const source = parsePlayerDescription(await response.text());
            const player = source && toPlayer(source, url);
            if (!player) throw new Error('no player description');
            return player;
        } catch (error) {
            this.log.debug({ url, error: (error as Error).message }, 'configured player did not answer');
            return undefined;
        }
    }

    // The server's token stays here: players accept commands from their own network without one
    private async sendDirect(url: string, playerId: string, command: string, params: URLSearchParams): Promise<void> {
        let response: Response;
        try {
            response = await fetch(`${url}/player/${command}?${params}`, {
                headers: { ...controllerHeaders, 'X-Plex-Target-Client-Identifier': playerId },
                signal: AbortSignal.timeout(commandTimeoutMs)
            });
        } catch (error) {
            throw new PlexError(`Could not reach the player at ${url}: ${(error as Error).message}`);
        }
        if (!response.ok) throw new PlexError(`The player returned ${response.status} for ${command}`, response.status);
    }
}
