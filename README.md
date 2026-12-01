# thoughts

Website to put thoughts, any thoughts

You write a text, with an optional title, and publish it to a permanent timeline. Texts can't be edited, deleted or searched. The only way back to an old one is to scroll, through either the texts or the timeline beside them. Anyone can read, but only the person with the password can publish.

## Run it locally

You need Node 26 or newer.

```sh
npm ci
THOUGHTS_PASSWORD='choose-a-password' COOKIE_SECURE=false npm start
```

Open <http://localhost:3000> and click **Log in** to write. The editor only appears after you log in. Texts are saved in `./data/thoughts.db`.

Run the checks with `npm run lint` and `npm test`.

## Run it in a container

Create a `.env` file next to `compose.yaml`. Git ignores it. Use a long, random password, because anyone can reach the login page. Keep the single quotes so that Compose doesn't treat `$` as a variable.

```sh
THOUGHTS_PASSWORD='a-long-random-password'
TZ=UTC
```

Then build and start it:

```sh
docker compose up -d --build   # or: podman compose up -d --build
```

To use the published image instead, log in to GHCR first, because the image is private. Use a classic token that has only `read:packages`.

```sh
docker login ghcr.io -u syndromenuts   # or: podman login ghcr.io -u syndromenuts
docker compose pull
docker compose up -d --no-build
```

| Setting | Default | Purpose |
|---|---|---|
| `THOUGHTS_PASSWORD` | none (required) | Password for publishing. Changing it logs out every session. |
| `TZ` | `UTC` in the container, system timezone locally | Timezone for displayed dates, such as `Europe/Paris` |
| `COOKIE_SECURE` | `true` | Set to `false` only to test over plain HTTP. |
| `PORT` | `3000` | Port the server listens on. `compose.yaml` expects 3000. |
| `DB_PATH` | `./data/thoughts.db` (`/data/thoughts.db` in the image) | Database file |

### HTTPS

Compose only makes the site available at `127.0.0.1:3000`. To put it online, use an HTTPS reverse proxy such as Caddy or nginx, and keep `COOKIE_SECURE=true`. If the proxy runs in another container, put both on the same network and forward to port 3000.

### Your texts and backups

Texts are stored in the `/data` volume. **Without that volume, replacing the container deletes them.** `docker compose down -v` also deletes the volume. Run only one copy of the app at a time.

To back up, stop the app before copying the database:

```sh
docker compose stop
docker compose cp thoughts:/data/thoughts.db ./thoughts-backup.db
docker compose start
```

The app can't change or delete texts, and database triggers block both. Someone with direct access to the database file could still remove those triggers.

## CI and releases

Every pull request, push to `main` and version tag runs lint and tests, then builds and smoke-tests the image. You can also start a run by hand. Pull requests never publish. After the checks pass, images for `linux/amd64` and `linux/arm64` are published to `ghcr.io/syndromenuts/thoughts`:

| Trigger | Image tags |
|---|---|
| Push to `main` | `latest`, `sha-<commit>` |
| Tag such as `v1.2.3` | `1.2.3`, `1.2`, `sha-<commit>` |

To release a version:

```sh
git tag v1.2.3
git push origin v1.2.3
```

If you push to `main` several times in quick succession, GitHub may skip the runs in between. Re-running an old `main` run moves `latest` back to that commit.
