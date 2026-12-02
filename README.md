# thoughts

Website to put thoughts, any thoughts

You write a text, with an optional title, and publish it to a permanent timeline. Texts can't be edited, deleted or searched. The only way back to an old one is to scroll, through either the texts or the timeline beside them. Anyone can read, but only the person with the password can publish.

You can also publish a voice recording instead of a text. Click **Record**, speak, then click **Stop**. The server transcribes the recording with [Whisper](https://github.com/openai/whisper), running on the server itself, so the audio never goes to another service. You can correct the transcript sentence by sentence before publishing. A published recording shows a player with its transcript folded away below. While it plays, the open transcript highlights the sentence and the word being spoken, and clicking a word plays from that point. Recordings stop after 10 minutes.

## Run it locally

You need Node 26 or newer.

```sh
npm ci
THOUGHTS_PASSWORD='choose-a-password' COOKIE_SECURE=false npm start
```

Open <http://localhost:3000> and click **Log in** to write. The editor only appears after you log in. Texts and recordings are saved in `./data/thoughts.db`.

When the server starts, it downloads the speech model (about 80 MB) into `./models`, unless it's already there.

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
| `WHISPER_LANGUAGE` | `english` | Language you speak in recordings, such as `french`. Whisper needs it, because it won't detect the language by itself. |
| `WHISPER_MODEL` | `onnx-community/whisper-base_timestamped` | Speech model. It must be a `_timestamped` model, which can time each word. Larger ones, such as `onnx-community/whisper-small_timestamped`, are more accurate but slower. In the image, it's a build argument: `docker compose build --build-arg WHISPER_MODEL=…` |
| `MODELS_PATH` | `./models` (`/app/models` in the image) | Where the speech model is kept |

### HTTPS

Compose only makes the site available at `127.0.0.1:3000`. To put it online, use an HTTPS reverse proxy such as Caddy or nginx, and keep `COOKIE_SECURE=true`. If the proxy runs in another container, put both on the same network and forward to port 3000.

Browsers only allow the microphone over HTTPS or on `localhost`, so the **Record** button doesn't appear over plain HTTP. A recording upload can be up to 20 MB. Raise the proxy's limit if it's lower, such as `client_max_body_size 20m;` in nginx, whose default is 1 MB.

Transcription runs on the server's CPU and takes a few seconds per minute of audio. The image includes the speech model, so it's about 200 MB larger.

### Your texts and backups

Texts and recordings are stored in the `/data` volume. **Without that volume, replacing the container deletes them.** `docker compose down -v` also deletes the volume. Run only one copy of the app at a time.

To back up, stop the app before copying the database:

```sh
docker compose stop
docker compose cp thoughts:/data/thoughts.db ./thoughts-backup.db
docker compose start
```

The app can't change or delete texts or recordings, and database triggers block both. Someone with direct access to the database file could still remove those triggers.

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
