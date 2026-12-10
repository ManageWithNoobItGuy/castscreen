# AGENTS.md: CastScreen

Guide for AI coding agents (Claude Code, Codex, Cursor and others) working on this repository.
Humans should start with [README.md](README.md) (Thai), which covers setup and operation.

## What this is

CastScreen casts contestants' screens onto one big screen over a local network, one person at a
time. It was built for a game-building competition: 11 Windows 11 PCs and a MacBook driving a
projector. It suits any room where several PCs need to be shown one at a time (classrooms,
hackathons, esports).

- **Contestant PCs** open `https://<server-ip>:8443` in Edge/Chrome, enter seat number + name,
  and press share (`getDisplayMedia`). Nothing is installed on them.
- **The big screen** opens `https://localhost:8443/display` on the server machine and picks
  who is on air with the keyboard or the side panel.
- **Video is peer-to-peer WebRTC** straight from the chosen PC to the display. The Node server
  only serves pages, relays signaling, and answers STUN. Only the PC on air sends video.

No build step, no framework, no database. Plain ES modules and inline `<script>` in each page.

## Run it

```bash
npm install
npm start              # macOS: wraps the server in `caffeinate` so the Mac never sleeps
npm run start:any      # any OS: plain `node server.js`
```

Requires **Node ≥ 20.15** (the STUN server uses `zlib.crc32`).

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | `8443` | HTTPS + WebSocket port |
| `STUN_PORT` | `3478` | UDP STUN port |
| `PLAIN_HTTP=1` | off | Serve plain HTTP. **Local testing only**: browsers allow screen sharing only on HTTPS or `localhost`. |

Second instance for testing next to a running one:

```bash
PLAIN_HTTP=1 PORT=8080 STUN_PORT=3479 node server.js
```

The self-signed certificate is generated on first run into `.cert/` (git-ignored, valid 10 years).
Each contestant browser shows a warning once: Advanced → Continue.

## File map

| Path | What it is |
|---|---|
| `server.js` | The whole backend: static routes, WebSocket signaling relay at `/ws`, STUN responder, keep-alive pings, crash guards. ~240 lines. |
| `public/index.html` | Contestant page: seat/name form, screen capture, one `RTCPeerConnection` per display request. Sky (light) theme. |
| `public/display.html` | Big-screen page: stage with two `<video>` elements, side panel (contestant list, auto-rotate, round clock, idle-screen mode, reset-all), keyboard shortcuts. Night theme panel. |
| `public/theme.css` | Design tokens and shared components (`vc-*` classes). Imports `/fonts/fonts.css`. |
| `public/fonts/` | Prompt + Anuphan (Thai + Latin subsets, SIL OFL), bundled so the system works offline. |
| `public/media/` | Optional idle-screen artwork `brand.mp4` / `brand.jpg`. **Git-ignored**; see its README. |
| `README.md` | Operator guide (Thai). |
| `docs/screenshots/` | README screenshots, taken from a test run with simulated contestants (canvas streams in place of `getDisplayMedia`). |
| `CHECKLIST.md` | Event-day rehearsal checklist, troubleshooting table, fallback plan (Thai). |

## Signaling protocol (JSON over WebSocket `/ws`)

The server gives every socket an `id` (string). It relays `watch`, `stop` and `signal` to the
socket named in `to` and replaces `to` with `from`. It acts on `hello` and `resetAll` itself.

| Message | Direction | Fields | Meaning |
|---|---|---|---|
| `hello` | client → server | `role: 'sender'\|'display'`, sender also `name, seat, sharing` | Register, or update seat/name/sharing. Senders re-send it on every state change and reconnect. |
| `welcome` | server → client | `id, urls[], iceServers[]` | Own id, LAN URLs to show contestants, STUN servers (`stun:<lan-ip>:3478`). |
| `list` | server → displays | `senders: [{id, name, seat, sharing}]` sorted by seat | Sent after every change. |
| `seat` | server → each sender | `duplicate: bool` | Another PC uses the same seat number. |
| `watch` | display → sender | `to, sid, dk` | "Send me your screen." The sender creates the offer. |
| `signal` | both ways | `to, sid, dk?, data: {sdp} \| {candidate} \| {error:'not-sharing'}` | SDP offer/answer and ICE candidates. |
| `stop` | display → sender | `to, sid, dk` | Close that peer connection. |
| `resetAll` | display → server | (none) | Server sends `reset` to every sender. Accepted only from a `display` socket. |
| `reset` | server → senders | (none) | Sender stops sharing, clears saved seat/name, reloads to `/#reset` (shows a notice). |

Identifiers:
- `sid`: one connection attempt (random, made by the display). Signals for an old `sid` are ignored.
- `dk`: the display page's own key, stable across WebSocket reconnects. A sender keeps at most one
  peer per `dk`: a new `watch` from the same display replaces the old connection.
- Displays select contestants by **seat**, plus the sender `id` to tell apart two PCs that typed
  the same seat. Seat survives reconnects; `id` does not.

## How the display switches (the delicate part)

`public/display.html`, functions `reconcile`, `startSession`, `promote`, `stopSession`, `onSignal`.

1. `selectSeat()` sets `wantedSeat`/`wantedId` and calls `reconcile()`.
2. `reconcile()` finds the sender. If it isn't sharing, show the placeholder. If a `pending`
   session is going to someone else, cancel it, then `startSession()`.
3. `startSession()` uses the **other** `<video>` element, sends `watch`, and waits.
4. The picture is swapped in only on the video's `playing` event **and only if
   `video.srcObject === sess.stream`**. A late `playing` from an older stream must never show
   under the wrong name. Then `promote()` shows it and stops the old session.
5. No first frame within 10 s: the seat goes into `noPicture` (warning icon in the list) and
   auto-rotate skips it.
6. On `connectionState === 'failed'` it reconnects to the same seat.

Server restarts do not interrupt video: peers are already connected directly, and both pages
reconnect the WebSocket every 1.5 s.

## Invariants: keep these when you change things

- **The server must not crash.** It runs unattended through an event. Keep the
  `uncaughtException`/`unhandledRejection` loggers, `ws.on('error')`, `maxPayload`, and the
  `try/catch` around `JSON.parse`. One malformed WebSocket frame used to kill the process.
- **Static file routes are allow-lists.** `/fonts/` and `/media/` match `[a-z0-9-]+\.(ext)`
  only, which blocks path traversal. Don't replace them with a generic static handler.
- **Capture is capped at 1080p30** (`getDisplayMedia` max constraints + `scaleResolutionDownBy`
  + `maxBitrate` 8 Mbps + `degradationPreference: 'balanced'`). Uncapped 4K capture dropped to
  about 12 fps on a contestant PC that was also running a game.
- **Keyboard shortcuts use `e.code`, not `e.key`**, so they work with non-Latin keyboard
  layouts (the operator uses Thai).
- **The built-in STUN server matters.** Browsers hide LAN IPs behind mDNS `*.local` names, and
  many venue networks block multicast. Without STUN, those networks get no picture at all.
- **Only the PC on air streams.** Don't add thumbnails of every PC without measuring bandwidth
  and CPU on the contestant machines.
- Operator state lives in the display's `localStorage` and survives reloads: `castClock`
  (`{state,total,remain,endAt}`), `castPanel` (collapsed), `castBrand`
  (`video|image|sky`). Contestants: `castSeat`, `castName`.
- All user-facing text is **Thai**. Code comments are English. Server logs are Thai with timestamps.

## Display features (for orientation)

Keyboard: `1`–`9` `0` `-` pick seats 1–11 in list order · `←`/`→` previous/next · `Space`
auto-rotate · `N` name tag · `H` collapse panel · `F` fullscreen · `D` stream stats (resolution,
fps, Mbps) · `T` start/pause the round clock · `R` reset the clock (only when stopped) ·
`B` stop casting and show the idle screen.

- Round countdown clock at the top: default 30 min, editable, ±1 min. Last 5 min turns yellow,
  last minute blinks, shows "หมดเวลา!" at zero. It moves to a corner over idle artwork.
- Idle screen: plain sky illustration, or `public/media/brand.mp4` / `brand.jpg`. Falls back to
  sky if the file is missing.
- "รีเซ็ตผู้แข่งทั้งหมด" (reset all contestants) asks for confirmation, then sends `resetAll`.

## Testing

There is no automated test suite. What has worked:

- **Many fake contestants in one browser**: run a `PLAIN_HTTP=1` instance and open several
  `http://localhost:8080/` iframes or tabs. Replace `getDisplayMedia` with a canvas stream
  (`canvas.captureStream(30)`, a different colour per seat) so you can check that the picture
  under each name tag is the right one. Background tabs are throttled; iframes in one
  foreground tab work better.
- **Server robustness**: send malformed frames (bad RSV bits), oversized messages, junk JSON,
  abrupt disconnects. The process must stay up.
- **Recovery**: kill and restart the server while a stream is on air. The picture must keep
  playing, and the list must rebuild within a few seconds.
- **No-mDNS networks**: drop `.local` candidates in the page. Connections must still succeed
  through the STUN (srflx) candidates.
- Real hardware rehearsal: [CHECKLIST.md](CHECKLIST.md).

## Known limits and ideas

- Designed for one LAN. Across subnets or the internet you would need TURN and real certificates.
- `npm start` uses macOS `caffeinate`; use `npm run start:any` elsewhere and disable sleep yourself.
- Contestant pages loaded before an update don't know new message types (for example `reset`).
  After deploying a change, have every PC refresh once.
- The design system (`theme.css`) comes from a Thai vibe-coding course and is easy to restyle:
  the tokens are CSS custom properties at the top.
