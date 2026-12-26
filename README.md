# MediaData

Cast & crew analytics for Plex movie and TV libraries: who appears most across your collection, how your library spreads across decades, genres and countries, how critics and audiences rate it, and a filter tool for finding titles by actor, director, writer, genre, studio, year, rating, length and watched state. A movie's page can start it playing on one of your Plex players. With a Claude API key, **Find a movie** takes a description in plain language and returns a ranked list from your library.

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

GitHub builds the image (`ghcr.io/sjurgemeyer/mediadata:latest`) on every push to `master`. [Deploying MediaData](docs/deploying.md) covers updating a server, rolling back and building the image yourself.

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
| `PLEX_PROFILES` | (none) | Other people on the Plex server and their tokens, as `Name=token,Name=token` (see [Profiles](#profiles)) |
| `PLEX_OWNER_NAME` | `Owner` | What the account `PLEX_TOKEN` belongs to is called in the profile list |
| `ANTHROPIC_API_KEY` | (none) | Claude API key; turns on [Find a movie](#find-a-movie) |
| `FIND_MOVIE_MODEL` | `claude-opus-5-5` | Claude model used by Find a movie |
| `FIND_MOVIE_DAILY_LIMIT` | `50` | Find a movie searches allowed per day; `0` for no limit |
| `PORT` | `3000` | Port the server listens on inside the container |
| `DATA_DIR` | `/data` | Where the database and image cache are stored |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

## How data flows

The server syncs your Plex libraries into SQLite when it starts and then every `SYNC_INTERVAL_MINUTES`. Each sync reads every library's listing from Plex (one request per library) to pick up new titles, watched state and edits, then fetches full cast and crew only for titles that are new or changed, 50 at a time. For TV libraries it also lists the episodes of every show whose episodes changed (new episodes, watch progress or edits), then fetches full credits for new or edited episodes; Plex keeps TV directors, writers and guest stars on episodes rather than shows. Titles and episodes removed from Plex are removed from the database. `POST /api/sync?full=1` re-fetches everything.

## Profiles

Out of the box, watched status is that of the account `PLEX_TOKEN` belongs to, normally the Plex server's owner. To let other people on the server see their own, give MediaData a Plex token for each of them:

```
PLEX_OWNER_NAME=Robin
PLEX_PROFILES=Alex=their-token,Sam=their-token
```

The owner is always in the list, so an entry that carries the owner's own token is left out. The names are yours to choose; they are what the **Watching as** list at the top of the page shows. The choice is remembered per browser, and everything follows it: the Watched column and filter, the counts, watched marks on title and person pages and on a show's episodes, and what Find a movie takes "seen" and "not seen" to mean. A movie started from MediaData is started as the chosen person, so it lands in their Plex history; if Plex refuses that for a profile, it plays as the owner and the page says so.

A movie's page has a **Mark watched** button beside its watched status (**Mark unwatched** once it is), and in the table of matches a click on a movie's Yes or No asks "Mark watched?" and a second click does it. It changes the movie in Plex for the chosen person, the same as marking it in a Plex app, and MediaData shows the change straight away.

There are no passwords: anyone who can open MediaData can pick any profile. Each sync asks Plex for every profile's watched state, one listing per library per person, plus an episode listing for each show whose watched episodes changed. A library that isn't shared with a person shows as unwatched for them. Removing someone from `PLEX_PROFILES` deletes their stored watched state.

Each person's token for your server is listed, for the owner, at `https://plex.tv/api/servers/<machine identifier>/shared_servers?X-Plex-Token=<owner token>`, as the `accessToken` of their entry; the machine identifier is at `/identity` on the Plex server. A token lets its holder use the server as that person, so keep `.env` private.

## Playing on a Plex player

**Watching on**, at the top of the page, lists your Plex players. Every movie has a **Play** button: under its title in the table of matches and in Find a movie results, and on its own page, which has the player list too. Play starts the movie from the beginning on the chosen player; the choice is remembered in the browser.

The list holds the players your Plex server reports as controllable: Plex apps that are open, on the same network as the server, and have remote control turned on (in the app's settings, often called "Advertise as player" or "Remote control"). Commands to these players are relayed by the Plex server. MediaData remembers every player it has seen. A player drops off the server's list when it sleeps or Plex is closed on it, and can take a while to return after waking; until it does, it stays in the list marked "not currently available" with Play turned off. The page checks again every few seconds while such a player is selected, and the &#8635; button beside the list checks at once. A player not seen for 60 days is forgotten.

Some players never show up in the server's list. Point MediaData at them directly with `PLEX_PLAYERS`, a comma-separated list of player addresses:

```bash
PLEX_PLAYERS=http://192.168.1.20:32500,http://192.168.1.21:8324
```

The port depends on the app; common ones are 32500 (Apple TV, iOS, Android and Android TV), 8324 (Roku) and 32433 (Plex HTPC and Plex for desktop). MediaData must be able to reach these addresses, and it sends them commands without your Plex token. A configured player appears in the list whenever it answers.

Players fetch the movie from the Plex server themselves, at the address in `PLEX_URL`. If that address only works from where MediaData runs (a Docker service name, or `localhost`), set `PLEX_ADVERTISE_URL` to one the players can reach, e.g. `http://192.168.1.10:32400`.

## Find a movie

With `ANTHROPIC_API_KEY` set, the filters pane of a movie library shows a **Find a movie** button. Describe what you feel like watching, by typing or with the **Speak** button, and Claude returns up to 25 movies from your library, best match first, each with a sentence on why it fits. For example: "a funny 90s movie under two hours that we haven't seen, nothing too scary".

A search makes two Claude API calls:

1. Claude reads the description and picks out what it states outright: genres, a range of years, running time, watched or not and by whom, age ratings, and actors or directors by name. The server applies those to the library.
2. Claude ranks the movies that are left, using the full description and what it knows about each film, including how violent, frightening or sexual it is. Plex has only the age rating for that, so those judgements come from Claude's own knowledge of the film and can be wrong, especially for obscure titles.

With [profiles](#profiles) set up, "seen" and "not seen" are about whoever is chosen under **Watching as**, unless the description names people: "something Alex and Sam haven't seen" keeps only movies neither has watched, and "none of us has seen" covers every profile. The line above the results says whose watched status was used.

The results stay in the panel while you open a movie's page from them and come back, and **Recent results** under the search box brings back the last ten searches. They are kept in the browser, so each device has its own.

The Speak button uses the browser's speech recognition, which only works on pages served over HTTPS (or on `localhost`), and not in every browser. Without it, type the description.

**Cost.** API usage is billed to the Claude Console account that owns the key, separately from any claude.ai subscription. What a search costs depends on how many movies pass the first step, because every one of them is sent to the second: a description with a genre or "unwatched" in it sends a fraction of the library, and one with no filters at all ("something good") sends every movie. Movies are sent with their plot summaries when 600 or fewer pass. The server logs the tokens each call used. `FIND_MOVIE_MODEL` picks the model (a smaller one such as `claude-haiku-5-5` costs far less per search), and `FIND_MOVIE_DAILY_LIMIT` caps searches per day.

**What is sent to Anthropic:** the description, and for each movie that passes the filters its title, year, genres, length, age rating, ratings, watched state, director, top-billed cast and plot summary. Nothing else, and never the Plex token.

### API

Requests that return watched state take a `profile`: the id of one of the profiles from `/api/libraries`, as a query parameter on `GET` requests and a field of the JSON body on `POST` requests. Without it, or with `0`, the answer is for the Plex server's owner.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/libraries` | Libraries with item counts, plus the profiles, sync status and whether Find a movie is available |
| GET | `/api/libraries/:id/items` | Every item in a library; people are listed once in `people` and referenced by id |
| GET | `/api/items/:id` | One item with external ids and its full credits, including character names; for shows, episode counts per credit and every episode with its air date |
| GET | `/api/people/:id` | One person and every title they're credited on |
| POST | `/api/sync` | Starts a sync in the background (`?full=1` re-fetches all credits) |
| GET | `/api/sync/status` | Progress of the current or last sync |
| GET | `/api/images/poster/:itemId?w=160` | A title's poster, resized by Plex and cached |
| GET | `/api/images/person/:personId?w=80` | A person's photo, resized by Plex and cached |
| GET | `/api/players` | Plex players seen so far, each with whether it is available now |
| POST | `/api/items/:id/play` | Starts a title on a player; JSON body `{"playerId": "..."}` |
| POST | `/api/libraries/:id/find` | Movies that fit a description, ranked by Claude; JSON body `{"request": "..."}` |
| POST | `/api/items/:id/watched` | Mark a movie watched or unwatched in Plex; JSON body `{"watched": true}` |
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
- `public`: the browser app (Vue 2 and Plotly from CDNs, no build step): `app.js` (page logic), `charts.js` (Plotly rendering), `components.js` (shared Vue components), `details.js` (title and person pages), `finder.js` (Find a movie)
- `test`: Vitest tests and the fake Plex server used by them
- `docs`: design notes

## Security

The Plex token stays on the server: the browser only talks to the MediaData API and never sees the token or the Plex address.

MediaData has no login of its own. Anyone who can reach it can browse your library data, trigger syncs, mark movies watched or unwatched for any profile, start playback on your players and run Find a movie searches on your API key (up to the daily limit), so run it on a trusted network, or behind a reverse proxy that adds authentication.
