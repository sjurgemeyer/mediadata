import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/server/db/index.js';
import { PlexClient } from '../src/server/plex/client.js';
import { parsePlayerDescription } from '../src/server/plex/players.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import type { LibraryItemsResponse } from '../src/server/db/queries.js';
import { FakePlayer, FakePlex } from './fixtures/fake-plex.js';
import { testConfig } from './helpers.js';

describe('players', () => {
    let plex: FakePlex;
    let direct: FakePlayer;
    let app: FastifyInstance;
    let movie: LibraryItemsResponse['items'][number];

    beforeAll(async () => {
        plex = new FakePlex({ movies: 3, shows: 0, castSize: 4 });
        await plex.listen();
        direct = new FakePlayer({ name: 'Den "Projector" & Screen', machineIdentifier: 'direct-player', product: 'Plex HTPC', deviceClass: 'pc', protocolCapabilities: 'timeline,playback' });
        await direct.listen();
        app = await buildApp({
            // A second configured address has nothing listening, as when a player is switched off
            config: testConfig({ plexUrl: plex.url, plexToken: plex.token, plexAdvertiseUrl: 'https://plex.home.example', plexPlayerUrls: [direct.url, 'http://127.0.0.1:9'] }),
            db: openDatabase(':memory:'),
            plex: new PlexClient({ url: plex.url, token: plex.token })
        });
        await app.sync.run();
        movie = ((await app.inject({ method: 'GET', url: '/api/libraries/1/items' })).json() as LibraryItemsResponse).items[0];
    });

    afterAll(async () => {
        await app.close();
        await direct.close();
        await plex.close();
    });

    beforeEach(() => {
        plex.failRequest = () => undefined;
        plex.commands.length = 0;
        direct.commands.length = 0;
    });

    const play = (itemId: number, payload: unknown) => app.inject({ method: 'POST', url: `/api/items/${itemId}/play`, payload: payload as object });

    it('lists players that accept playback, from the server and from configured addresses', async () => {
        const response = await app.inject({ method: 'GET', url: '/api/players' });
        expect(response.statusCode).toBe(200);
        expect(response.json().players).toEqual([
            { id: 'fake-player-bedroom', name: 'Bedroom', product: 'Plex for Roku', deviceClass: 'stb', available: true },
            { id: 'direct-player', name: 'Den "Projector" & Screen', product: 'Plex HTPC', deviceClass: 'pc', available: true },
            { id: 'fake-player-tv', name: 'Living Room TV', product: 'Plex for Apple TV', deviceClass: 'stb', available: true }
        ]);
        expect(response.body).not.toContain(direct.url);
    });

    it('plays a title on a listed player through the Plex server', async () => {
        const response = await play(movie.id, { playerId: 'fake-player-tv' });
        expect(response.statusCode).toBe(200);
        expect(response.json().player).toMatchObject({ id: 'fake-player-tv', name: 'Living Room TV' });

        expect(plex.commands).toHaveLength(1);
        const [command] = plex.commands;
        const queueId = [...plex.playQueues.keys()].at(-1)!;
        expect(plex.playQueues.get(queueId)).toBe(`server://${plex.machineIdentifier}/com.plexapp.plugins.library/library/metadata/${movie.ratingKey}`);
        expect(command.path).toBe('/player/playback/playMedia');
        expect(command.target).toBe('fake-player-tv');
        expect(command.params).toMatchObject({
            machineIdentifier: plex.machineIdentifier,
            key: `/library/metadata/${movie.ratingKey}`,
            containerKey: `/playQueues/${queueId}?window=100&own=1`,
            offset: '0',
            // Players are pointed at the advertised server address, not the one MediaData uses
            protocol: 'https',
            address: 'plex.home.example',
            port: '443',
            token: plex.transientToken
        });
        expect(direct.commands).toHaveLength(0);
    });

    it('plays on a configured player directly, without sending it the Plex token', async () => {
        const response = await play(movie.id, { playerId: 'direct-player' });
        expect(response.statusCode).toBe(200);
        expect(plex.commands).toHaveLength(0);
        expect(direct.commands).toHaveLength(1);
        const [command] = direct.commands;
        expect(command.path).toBe('/player/playback/playMedia');
        expect(command.target).toBe('direct-player');
        expect(command.token).toBeUndefined();
        expect(command.params.key).toBe(`/library/metadata/${movie.ratingKey}`);
        expect(JSON.stringify(command)).not.toContain(plex.token);
    });

    it('remembers a player that drops off Plex\'s list, as unavailable, until it returns', async () => {
        await app.inject({ method: 'GET', url: '/api/players' });
        const bedroom = plex.players.splice(plex.players.findIndex(player => player.name === 'Bedroom'), 1)[0];
        try {
            const asleep = (await app.inject({ method: 'GET', url: '/api/players' })).json().players;
            // Available players come first
            expect(asleep.map((player: { name: string; available: boolean }) => [player.name, player.available]))
                .toEqual([['Den "Projector" & Screen', true], ['Living Room TV', true], ['Bedroom', false]]);
            const response = await play(movie.id, { playerId: 'fake-player-bedroom' });
            expect(response.statusCode).toBe(404);
            expect(response.json().error).toContain('not available right now');
            expect(plex.commands).toHaveLength(0);
        } finally {
            plex.players.unshift(bedroom);
        }
        const awake = (await app.inject({ method: 'GET', url: '/api/players' })).json().players;
        expect(awake.every((player: { available: boolean }) => player.available)).toBe(true);
        expect((await play(movie.id, { playerId: 'fake-player-bedroom' })).statusCode).toBe(200);
    });

    it('numbers commands in increasing order', async () => {
        await play(movie.id, { playerId: 'fake-player-tv' });
        await play(movie.id, { playerId: 'fake-player-tv' });
        const [first, second] = plex.commands.map(command => Number(command.params.commandID));
        expect(second).toBeGreaterThan(first);
    });

    it('rejects unknown items, unknown players and players that cannot play', async () => {
        expect((await play(999999, { playerId: 'fake-player-tv' })).statusCode).toBe(404);
        expect((await play(movie.id, { playerId: 'nobody' })).statusCode).toBe(404);
        expect((await play(movie.id, { playerId: 'fake-player-display' })).statusCode).toBe(404);
        expect((await play(movie.id, {})).statusCode).toBe(400);
        expect(plex.commands).toHaveLength(0);
    });

    it('refuses requests a web page on another site could send without permission', async () => {
        const form = await app.inject({ method: 'POST', url: `/api/items/${movie.id}/play`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'playerId=fake-player-tv' });
        const text = await app.inject({ method: 'POST', url: `/api/items/${movie.id}/play`, headers: { 'content-type': 'text/plain' }, payload: '{"playerId":"fake-player-tv"}' });
        expect(form.statusCode).toBeGreaterThanOrEqual(400);
        expect(text.statusCode).toBeGreaterThanOrEqual(400);
        expect(plex.commands).toHaveLength(0);
    });

    it('reports Plex failures without revealing its address', async () => {
        plex.failRequest = path => (path.startsWith('/player/') || path === '/clients' ? 500 : undefined);
        const list = await app.inject({ method: 'GET', url: '/api/players' });
        expect(list.statusCode).toBe(502);
        expect(list.body).not.toContain(plex.url);

        plex.failRequest = path => (path.startsWith('/player/') ? 500 : undefined);
        const response = await play(movie.id, { playerId: 'fake-player-tv' });
        expect(response.statusCode).toBe(502);
        expect(response.body).not.toContain(plex.url);
    });

    it('reads a player description in XML or JSON', () => {
        expect(parsePlayerDescription('<MediaContainer><Player title="A &amp; B&#39;s TV" machineIdentifier="abc" protocolCapabilities="playback"/></MediaContainer>'))
            .toEqual({ title: "A & B's TV", machineIdentifier: 'abc', protocolCapabilities: 'playback' });
        expect(parsePlayerDescription('{"MediaContainer":{"Player":[{"title":"TV","machineIdentifier":"abc"}]}}')).toEqual({ title: 'TV', machineIdentifier: 'abc' });
        expect(parsePlayerDescription('<html>not a player</html>')).toBeUndefined();
    });

    it('reads player addresses and the advertised server address from the environment', () => {
        const env = { PLEX_URL: 'http://plex:32400/', PLEX_TOKEN: 't' };
        expect(loadConfig(env)).toMatchObject({ plexAdvertiseUrl: 'http://plex:32400', plexPlayerUrls: [] });
        expect(loadConfig({ ...env, PLEX_ADVERTISE_URL: 'http://192.168.1.10:32400/', PLEX_PLAYERS: ' http://192.168.1.20:32500/, http://tv.lan:8324 ' }))
            .toMatchObject({ plexAdvertiseUrl: 'http://192.168.1.10:32400', plexPlayerUrls: ['http://192.168.1.20:32500', 'http://tv.lan:8324'] });
        expect(() => loadConfig({ ...env, PLEX_PLAYERS: '192.168.1.20:32500' })).toThrow(/PLEX_PLAYERS/);
    });
});
