# Video Downloader

A small Node.js/Express web app that looks up supported public video URLs and streams video or audio downloads to the visitor. It includes format selection, MP4 video output, MP3 audio conversion, merged MP4 output, URL checks, rate limits, request timeouts, and a health endpoint.

## Render Free deployment

The repository includes `render.yaml` and a multi-architecture Dockerfile. The Blueprint selects Render's **Free** web-service plan and builds the application from the repository's `Dockerfile`. No database, persistent disk, external paid API, payment credential, or other paid resource is configured.

Render supplies `PORT` at runtime. Express binds to `0.0.0.0`. `yt-dlp`, Node.js, and FFmpeg are installed in the container. The health check is `/api/health`.

### Free-plan behavior

Render Free web services spin down after 15 minutes without inbound traffic and can take about a minute to wake on the next request. The local filesystem is ephemeral and is cleared on restarts, redeploys, and spin-downs. This app streams downloads instead of storing finished video files; any in-flight download can still be interrupted by a restart or sleep. Downloads cannot resume after that happens. The temporary directory is only scratch space and is cleaned at startup and periodically while the process is awake.

The Blueprint limits downloads to one at a time and caps a download at 60 minutes to fit a small free instance. High resolution video and MP3 conversion can be slow or run out of CPU or memory on the free plan. Keep testing with short, low-resolution clips and avoid treating the free instance as an always-on service. Render documents its [Free plan limits](https://render.com/docs/free), [sleep behavior](https://render.com/docs/faq), and [HTTP response time limit](https://render.com/articles/why-does-my-app-time-out-after-30-seconds).

## Publish from an Android phone

The project files are prepared in the repository. If you are using this checkout inside AntiGem, do not upload `.env`; it is ignored by Git and contains local settings. The safest phone workflow is to transfer the source files to Termux, then push them to GitHub with GitHub CLI's browser-based sign-in.

1. In AntiGem, download the prepared source ZIP linked in the chat, then save it to your phone's **Downloads** folder.
2. Install/open Termux from a trusted source. In Termux, run `termux-setup-storage` and allow file access.
3. Install the tools and unpack the ZIP:

   ```sh
   pkg update
   pkg install git gh unzip
   mkdir -p ~/video-downloader
   unzip ~/storage/downloads/render-video-downloader-source.zip -d ~/video-downloader
   cd ~/video-downloader
   ```

4. Sign in to GitHub without sending credentials to anyone:

   ```sh
   gh auth login
   ```

   Choose GitHub.com, HTTPS, and browser/device authentication. Complete the displayed code on GitHub yourself. Do not paste a token into chat.
5. Create and push a **public** GitHub repository:

   ```sh
   gh repo create video-downloader --public --source=. --remote=origin --push
   ```

   If that repository name is already taken in your account, choose another name. Confirm `.env` is absent before pushing: `git status --short` should not list it.

## Connect GitHub to Render

1. Open [Render](https://dashboard.render.com/) in your phone browser and sign in or create an account.
2. Choose **New → Blueprint** and connect your GitHub account when Render asks. Select the repository you just pushed.
3. Render reads `render.yaml`. Confirm the service plan is **Free** before creating it. The configuration creates one web service only.
4. Start the first deploy. Render builds the Dockerfile in its own build environment; Docker does not need to be installed on your phone.
5. When the deploy is live, open the `onrender.com` URL shown on the service page. Confirm `/api/health` returns `{"status":"ok","service":"video-download-site"}`.
6. Paste a public video URL and try a short MP4, MP3, and merged MP4 option. The first visit after the service sleeps may take about a minute. If a download is cut off during a restart or sleep, start it again.

Render Blueprints are documented at [Blueprint YAML](https://render.com/docs/blueprint-spec), and Docker builds at [Docker on Render](https://render.com/docs/docker). A Blueprint describes the service; it does not deploy until you create/sync it in your Render account.

## Local Docker

Docker Engine and Compose are optional for Render deployment. For a local container build:

```sh
docker build -t video-downloader .
docker run --rm -p 3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e TMPDIR=/tmp/video-downloader \
  -e DOWNLOAD_DIR=/tmp/video-downloader \
  video-downloader
```

The Dockerfile selects the official yt-dlp release binary for the target Linux architecture and includes FFmpeg. It supports BuildKit `amd64` and `arm64` builds.

## Runtime settings

Render values live in `render.yaml`; the local example is `.env.example`. Do not commit `.env`. Important settings:

| Variable | Purpose | Render value |
| --- | --- | ---: |
| `PORT` | HTTP listen port supplied by Render | Render-managed |
| `MAX_CONCURRENT_DOWNLOADS` | Active download cap | `1` |
| `MAX_CONCURRENT_INFO` | Metadata lookup cap | `1` |
| `MAX_DOWNLOAD_DURATION` | Maximum download seconds | `3600` |
| `DOWNLOAD_DIR`, `TMPDIR` | Scratch directory | `/tmp/video-downloader` |
| `RATE_LIMIT_MAX` | Requests per IP per window | `30` |
| `DOWNLOAD_RATE_LIMIT_MAX` | Download requests per IP per window | `5` |
| `TEMP_FILE_TTL_MS` | Scratch file age before cleanup | `86400000` |

`ALLOWED_DOMAINS` can restrict the submitted URL hostnames. The application also rejects non-public IP ranges. Render's network and this DNS validation cannot guarantee protection against every DNS-rebinding behavior by an extractor; avoid accepting untrusted/private links as a security boundary.

## Tests and local checks

```sh
npm ci
npm run check
npm test
```

The tests cover health, public/private address classification, unsafe URL rejection, and request rate limiting. They do not require an account or a live video site. A real video download check requires `yt-dlp` and FFmpeg on the test machine. A Docker build requires Docker BuildKit.

## Existing deployment files

The checkout may also contain Compose, Nginx, and egress-proxy files from an Oracle Cloud deployment preparation. Render does not use those files; its Blueprint uses `render.yaml` and the root `Dockerfile`. They are retained in the checkout and are not required for Render.

## Responsible use

Only download content you are authorized to access. Respect copyright law and each platform's terms. A public service can be abused; use the included limits and monitor Render logs and usage.
