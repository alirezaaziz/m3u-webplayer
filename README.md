# M3U WebPlayer

**[iptvstream.pages.dev](https://iptvstream.pages.dev)** — free, private, in-browser player for M3U / M3U8 playlists and Xtream Codes IPTV.
No sign-up, no install, no tracking. Your playlist is read and stored only in your own browser.

![M3U WebPlayer](public/icons/og.png)

> M3U WebPlayer is only a player. It does not host, provide or link to any channels or content.
> You bring your own playlist and are responsible for having the right to watch it.

---

## Features

**Loading playlists**
- Open a `.m3u` / `.m3u8` file (drag & drop anywhere on the start screen), paste a URL, or sign in with **Xtream Codes** (optionally including movies and series)
- One-click demo with free public news channels from [iptv-org](https://github.com/iptv-org/iptv)
- Playlists are saved in IndexedDB, so very large lists (100k+ channels) survive reloads
- Refresh a remote playlist from Settings without losing your place

**Browsing**
- Instant search (`/` to focus, `Enter` to play the first result)
- Group filters built from `group-title` (multi-group `A;B` supported) — chips for a few groups, a dropdown for many
- Favorites, recently watched, hide channels (with undo), remove channels (with undo)
- Sort: custom (drag to reorder) · A→Z · Z→A · by group · favorites first
- List and grid views; progressive rendering keeps huge lists smooth
- Right-click — or long-press on touch screens — for the channel menu

**Playback**
- HLS via [hls.js](https://github.com/video-dev/hls.js) with automatic fallback to MPEG-TS / FLV via [mpegts.js](https://github.com/xqq/mpegts.js) (loaded only when needed), then native `<video>`
- Native HLS on Safari / iOS
- Quality selector, playback speed (VOD), subtitles / CC, seek bar with buffer and hover preview
- Picture-in-picture, screenshot, fullscreen (landscape lock on phones)
- Auto-retry with countdown (skipped for 4xx errors), stream health indicator, optional resolution / bitrate / FPS overlay
- Lock-screen & media-key controls (Media Session API)
- Video filters (brightness, contrast, saturation), sleep timer, 6 accent colours
- Resume last channel on startup (optional)

**App**
- Installable PWA (desktop, Android, iOS) with an offline-capable shell
- Phone layout: video on top, channel list underneath
- Keyboard-friendly and screen-reader labelled controls

### Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` / `K` | Play / pause |
| `↑` / `↓` | Previous / next channel |
| `←` / `→` | Volume |
| `J` / `L` | Seek −10 s / +10 s |
| `M` | Mute |
| `F` | Fullscreen (or double-click the video) |
| `S` | Favorite current channel |
| `C` | Subtitles |
| `/` | Search |
| `Esc` | Close menus / panels |

---

## Project structure

```
public/                  ← everything that is served (Pages build output)
  index.html             app shell, landing page, SVG icon sprite
  style.css
  app.js                 all app logic (ES module, no build step)
  sw.js                  service worker
  manifest.webmanifest
  _headers               security headers & caching for Cloudflare Pages
  robots.txt
  icons/                 favicons, PWA icons, social preview (og.png)
  vendor/                hls.js 1.7.4, mpegts.js 1.8.2 (self-hosted, pinned)
functions/
  api/proxy.js           same-origin proxy (Cloudflare Pages Function)
  api/config.js          tells the app which server features are enabled
wrangler.toml            Pages project config
```

There is no build step: what's in `public/` is what gets deployed.

---

## Deploying to Cloudflare Pages

### Option A — connect the GitHub repo (recommended)

1. Push this repo to GitHub.
2. Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git** → pick the repo.
3. Build settings:
   - **Framework preset:** None
   - **Build command:** *(leave empty)*
   - **Build output directory:** `public`
4. Deploy. Every push to `main` redeploys automatically; pull requests get preview URLs.

The `functions/` folder is detected automatically, and `/api/*` runs as Pages Functions.

### Option B — deploy from your machine

```bash
npm install
npx wrangler login
npm run deploy          # = wrangler pages deploy (uses wrangler.toml)
```

### After the first deploy

- Live at **https://iptvstream.pages.dev**. If you add a custom domain, update the `og:` / canonical URLs at the top of `public/index.html` so link previews show the image. Everything else uses relative URLs.
- Optional: add a custom domain under **Custom domains**, and turn on **Web Analytics** (privacy-friendly, no cookies, no code changes) under **Metrics**.

---

## Why there is a proxy (and its limits)

`pages.dev` is HTTPS-only. Many IPTV and Xtream servers are plain `http://` and/or don't send CORS headers, and browsers block both from an HTTPS page. So:

| What | Behaviour |
|---|---|
| **Playlists** (M3U / Xtream `get.php`) | The app first fetches directly; if that's blocked it retries through `/api/proxy` on your own deployment. Only responses that look like M3U are relayed (max 60 MB). Always on. |
| **HTTPS streams** | Play directly from the stream server — no proxy involved. |
| **HTTP streams** | Can't play on an HTTPS site. The app explains this and offers **Copy URL** (to open in VLC etc.), unless you enable the stream proxy. |

The proxy only answers same-origin requests from the app, blocks private / loopback addresses, never caches, and never logs URLs (Xtream URLs contain passwords).

### Stream proxy (off by default)

Setting `ALLOW_STREAM_PROXY = "true"` (in `wrangler.toml`, or **Settings → Variables** in the dashboard) makes `/api/proxy` also relay video: HLS manifests are rewritten so that every segment goes through your deployment. With it on, `http://` channels play, and so do streams that fail because of CORS.

Think carefully before enabling it on a public deployment:

- **Quota & cost:** every video segment is a Functions request. A single viewer makes a request every 2–10 seconds, so the free plan (100k requests a day) runs out quickly with several viewers.
- **Cloudflare's terms:** relaying video through Workers / Pages may conflict with Cloudflare's terms of service. Read them first.
- **Liability:** your deployment would be relaying whatever content users load. On a public tool, that's your responsibility.

It's a good fit for a **private** deployment (for example, behind Cloudflare Access). For a public tool, keep it off.

---

## Local development

```bash
npm install
npm run dev            # wrangler pages dev → http://localhost:8788 (static site + Functions)
npm run check          # syntax check for all JS files
```

Any static server works for the UI alone (`npx serve public`), but then `/api/*` doesn't exist and the proxy fallback is unavailable.

To try the stream proxy locally: `npx wrangler pages dev --binding ALLOW_STREAM_PROXY=true`.

### Updating the vendored players

```bash
npm pack hls.js@<version> mpegts.js@<version>
# copy dist/hls.min.js, dist/hls.worker.js and dist/mpegts.js into public/vendor/ with the version in the filename,
# then update the paths in index.html, app.js (HLS_WORKER, MPEGTS_SRC) and sw.js (SHELL), and bump VERSION in app.js + sw.js.
```

---

## Browser support

Current Chrome, Edge, Firefox, Safari (macOS & iOS 16.4+) and Samsung Internet.
Stream codecs are up to the browser. HEVC/H.265 and AC-3 audio, which are common in IPTV, don't play everywhere.

## Privacy

- Playlists, favorites, history and settings are stored only in your browser (IndexedDB / localStorage). Use **Settings → Forget** to remove the playlist.
- Streams are fetched by your browser directly from the stream server.
- A playlist URL is sent to this site's `/api/proxy` only when a direct fetch is blocked. It isn't stored or logged.
- The **Share** button is hidden for playlist URLs that contain credentials.
- No analytics, cookies or third-party scripts are included.

## License

[MIT](LICENSE)
