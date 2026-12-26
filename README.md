# MediaData

Cast & crew analytics for Plex movie and TV libraries: who appears most across your collection, how your library spreads across decades, genres and countries, how critics and audiences rate it, and a filter tool for finding titles by actor, director, writer, genre, studio, year, rating, length and watched state. A movie's page can start it playing on one of your Plex players.

MediaData is its own project. It grew out of [Medialytics](https://github.com/Drewpeifer/medialytics) by Drew Peifer and remains under the same GPL-3.0 license.

## Running with Docker

1. Put `docker-compose.yaml` in a folder, copy `.env.example` to `.env` beside it and set:
   - `PLEX_URL`: your Plex server, e.g. `http://192.168.1.10:32400`
   - `PLEX_TOKEN`: your Plex token ([how to find it](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/)). Treat it like a password.
2. Start it with the published image:
   ```bash
   docker compose pull
   docker compose up -d
   ```
3. Open http://localhost:8088

GitHub builds the image (`ghcr.io/sjurgemeyer/medialytics:latest`) on every push to `master`. [Deploying MediaData](docs/deploying.md) covers updating a server, rolling back and building the image yourself.

The version under the MediaData title is the date of the latest commit followed by that commit's number within the day (e.g. `2026.10.28.3`), stamped when the image is built, so you can check which commit is deployed.

`SERVER_IP` and `SERVER_TOKEN` (the Medialytics variable names) are accepted in place of `PLEX_URL` and `PLEX_TOKEN`.

The container keeps its SQLite database and image cache in `/data`; the compose file mounts `./data` there. Back up `data/mediadata.db` if you like; everything in it can be re-synced from Plex.

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PLEX_URL` | (required) | Plex server URL |
| `PLEX_TOKEN` | (required) | Plex token |
| `SYNC_INTERVAL_MINUTES` | `15` | Minutes between background syncs with Plex |
| `PLEX_PLAYERS` | (none) | Addresses of Plex players to control directly, comma-separated, e.g. `http://192.168.1.20:32500` (see [Playing on a Plex player](#playing-on-a-plex-player)) |
| `PLEX_ADVERTISE_URL` | `PLEX_URL` | The Plex server address players are told to fetch media from, if they can't use `PLEX_URL` |
| `PORT` | `3000` | Port the server listens on inside the container |
| `DATA_DIR` | `/data` | Where the database and image cache are stored |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

## How data flows

The server syncs your Plex libraries into SQLite when it starts and then every `SYNC_INTERVAL_MINUTES`. Each sync reads every library's listing from Plex (one request per library) to pick up new titles, watched state and edits, then fetches full cast and crew only for titles that are new or changed, 50 at a time. For TV libraries it also lists the episodes of every show whose episodes changed (new episodes, watch progress or edits), then fetches full credits for new or edited episodes; Plex keeps TV directors, writers and guest stars on episodes rather than shows. Titles and episodes removed from Plex are removed from the database. `POST /api/sync?full=1` re-fetches everything.

## Playing on a Plex player

A movie's page has a **Play** button and a list of players. Play starts the movie from the beginning on the chosen player; the choice is remembered in the browser.

The list holds the players your Plex server reports as controllable: Plex apps that are open, on the same network as the server, and have remote control turned on (in the app's settings, often called "Advertise as player" or "Remote control"). Commands to these players are relayed by the Plex server. The &#8635; button beside the list looks for players again.

Some players never show up in the server's list. Point MediaData at them directly with `PLEX_PLAYERS`, a comma-separated list of player addresses:

```bash
PLEX_PLAYERS=http://192.168.1.20:32500,http://192.168.1.21:8324
```

The port depends on the app; common ones are 32500 (Apple TV, iOS, Android and Android TV), 8324 (Roku) and 32433 (Plex HTPC and Plex for desktop). MediaData must be able to reach these addresses, and it sends them commands without your Plex token. A configured player appears in the list whenever it answers.

Players fetch the movie from the Plex server themselves, at the address in `PLEX_URL`. If that address only works from where MediaData runs (a Docker service name, or `localhost`), set `PLEX_ADVERTISE_URL` to one the players can reach, e.g. `http://192.168.1.10:32400`.

### API

| Method | Path | Returns |
|---|---|---|
| GET | `/api/libraries` | Libraries with item counts, plus sync status |
| GET | `/api/libraries/:id/items` | Every item in a library; people are listed once in `people` and referenced by id |
| GET | `/api/items/:id` | One item with external ids and its full credits, including character names; for shows, episode counts per credit and every episode with its air date |
| GET | `/api/people/:id` | One person and every title they're credited on |
| POST | `/api/sync` | Starts a sync in the background (`?full=1` re-fetches all credits) |
| GET | `/api/sync/status` | Progress of the current or last sync |
| GET | `/api/images/poster/:itemId?w=160` | A title's poster, resized by Plex and cached |
| GET | `/api/images/person/:personId?w=80` | A person's photo, resized by Plex and cached |
| GET | `/api/players` | Plex players that can be told what to play |
| POST | `/api/items/:id/play` | Starts a title on a player; JSON body `{"playerId": "..."}` |
| GET | `/api/health` | Health check |

### Images

Posters and headshots are fetched through Plex's photo transcoder the first time they're shown, stored under `/data/images`, and served from there afterwards. Widths snap to 80, 160, 320 or 640 pixels. URLs include a version that changes with the artwork, so browsers cache them indefinitely.

## Development

Requires Node.js 24 or newer.

```bash
npm install
npm run fake-plex          # a fake Plex server on :32499 with generated data and two players (token: test-token)
PLEX_URL=http://localhost:32499 PLEX_TOKEN=test-token npm run dev
npm test                   # unit and API tests
npm run typecheck
```

- `src/server`: Fastify server, SQLite database and migrations
- `public`: the browser app (Vue 2 and Plotly from CDNs, no build step): `app.js` (page logic), `charts.js` (Plotly rendering), `components.js` (shared Vue components)
- `test`: Vitest tests and the fake Plex server used by them
- `docs`: design notes

## Security

The Plex token stays on the server: the browser only talks to the MediaData API and never sees the token or the Plex address.

MediaData has no login of its own. Anyone who can reach it can browse your library data, trigger syncs and start playback on your players, so run it on a trusted network, or behind a reverse proxy that adds authentication.
