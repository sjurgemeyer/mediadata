# Deploying MediaData

GitHub builds the Docker image; the machine that runs MediaData only pulls it. Nothing is built there and it needs no checkout of the source.

## How a change reaches the server

1. Push to `master`. The "Build and publish the Docker image" workflow builds the image for amd64 and arm64 and publishes it as `ghcr.io/sjurgemeyer/medialytics:latest`. It takes a few minutes; follow it on the repository's Actions tab.
2. On the server, pull the new image and restart the container (below).

The workflow also runs every Sunday, so `:latest` picks up base-image updates even when the code hasn't changed. Pushing a tag like `1.2.0` publishes `:1.2.0` as well, for pinning a known-good version.

## Updating the server

The deployment is one folder holding `docker-compose.yaml`, `.env` and `data/`. On a Synology that is typically under the Docker shared folder, e.g. `/volume2/docker/medialytics`, which only root can read, so the commands need `sudo`.

```bash
ssh <your-nas>
cd /volume2/docker/medialytics
sudo docker compose pull
sudo docker compose up -d --remove-orphans
sudo docker image prune -f        # optional: delete the image that was replaced
```

`pull` downloads the new image without touching the running container, and `up -d` then replaces the container only if the image or the configuration changed. The database and image cache live in `data/` and carry over.

To confirm what is running, open the app and read the version under the MediaData title: it is the date of the latest commit in the image, then that commit's number within the day. The same value is at `/api/health`:

```bash
curl -s http://localhost:8088/api/health
```

## Setting up a new server

1. Create a folder for the deployment and copy `docker-compose.yaml` from this repository into it.
2. Create `.env` beside it from `.env.example`, with at least `PLEX_URL` and `PLEX_TOKEN`. Keep it readable by root only (`chmod 600 .env`); the token is as good as a password.
3. Start it:
   ```bash
   sudo docker compose pull
   sudo docker compose up -d
   ```
4. Open `http://<server>:8088`.

When `docker-compose.yaml` changes in the repository (a new environment variable, say), copy the new file to the server before pulling.

## If the pull is refused

`docker compose pull` answering `denied` or `unauthorized` means the image package is private. Either make it public (GitHub → your profile → Packages → medialytics → Package settings → Change visibility), or sign the server in once with a personal access token that has the `read:packages` scope:

```bash
sudo docker login ghcr.io -u <github-username>
```

## Rolling back

Point the compose file at an earlier image and bring it up again. Tagged releases stay available by version:

```yaml
    image: ghcr.io/sjurgemeyer/medialytics:1.2.0
```

```bash
sudo docker compose up -d
```

An older image may not be able to read a database that a newer one has upgraded. If it won't start, move `data/mediadata.db` aside and let it re-sync from Plex; everything in it comes from Plex.

## Building locally instead

To run an image built from a checkout, for trying a change before pushing, build it under the name the compose file uses:

```bash
docker build -t ghcr.io/sjurgemeyer/medialytics:latest .
docker compose up -d
```

Build from a git checkout: the build reads the git history to stamp the version.
