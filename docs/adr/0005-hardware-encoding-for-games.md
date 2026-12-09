# ADR 0005: Sharing games: hardware encoding, faster capture, higher priority

- Status: accepted
- Date: 2026-12-09
- Changes: the Motion default of [ADR 0002](0002-screen-share-codecs.md)

## Context

The team shares games, and the share fell apart whenever the game was demanding: a few frames a
second, while Discord holds 1440p60. ADR 0002 picked VP9 for 60 fps from a benchmark in
Playwright's Chromium, with synthetic screens and nothing else running, where every encoder ran
in software. It never measured a share while a game ran.

`task bench:load` does that now. The desktop app shares this machine's screen through a fresh hub
and LiveKit, a browser watches in focus, and a stand-in game covers the screen in front: a
full-screen WebGL shader in its own process, GPU-bound, drawn in 64 draws a frame like a game;
"+ CPU" also keeps every thread busy. Hardware: Intel Core Ultra 9 275HX (24 threads), NVIDIA RTX
5070 laptop GPU, a 1080p display (so the 1440p60 preset captures at 1080p), Electron 44 (Chromium
152).

## Findings

1. **Which encoders Chromium uses.** In Electron on Windows, H.264 *High* and H.265 go to the GPU
   (Media Foundation: NVENC here, AMF and Quick Sync elsewhere). H.264 Baseline goes to OpenH264,
   VP8, VP9 and AV1 to software (libvpx, libaom); AV1 stays in software even with Chromium's
   `MediaFoundationAV1Encoding`. At 1440p60, from an in-memory source with nothing else running:

   | Encoder | fps | Time per frame |
   |---|---|---|
   | VP9 (libvpx) | 57 | 8.0 ms of CPU, for each of the two layers |
   | H.264 Baseline (OpenH264) | 60 | 13.0 ms of CPU |
   | H.264 High (NVENC) | 60 | 7.3 ms on the GPU's encoder |
   | H.265 (NVENC) | 60 | 6.4 ms on the GPU's encoder |

2. **Dislackso's H.264 never used the GPU.** LiveKit's client leaves the H.264 profile to the
   media server, which takes the first one in the browser's offer: Constrained Baseline. With
   High first it negotiates `64001f` and Chromium encodes on the GPU. LiveKit's client also seeds
   the start bitrate on the first H.264 attribute line; with only the payload list reordered,
   the bandwidth estimate started at 300 kbps and sat at 6 Mbps after 30 s.

3. **Capture loses frames on its own timer.** Chromium polls the screen at the frame rate asked
   for. With a 60 fps game in front, it captured 40–47 fps; polling at 120 Hz captured 54 (and an
   idle screen 60 instead of 57). Under a heavier game (40 fps) neither got more than 33: what
   the game shows. Windows Graphics Capture and DXGI duplication behaved the same, and a higher
   GPU scheduling priority for the app (D3DKMT HIGH or REALTIME) changed nothing.

4. **A busy CPU starves the whole share.** With every thread busy and the game in front, the app
   got about 0.4 of a core and every codec fell to **13 fps**. At above-normal priority it kept
   46–51 fps while using under a core; high priority did no better and froze twice.

5. **What sharing costs the game.** A GPU-bound stand-in at 63 fps alone ran at 60–64 fps while
   shared with either codec, the drawing overlay on or off; the app took 0.9 (H.264 on the GPU)
   to 1.2–1.5 (VP9) cores from it. The overlay changes nothing for the stand-in, a composited
   window itself, but a full-screen DirectX game presents straight to the screen (independent
   flip, which variable refresh needs) only while no window is on top of it, and the overlay was
   on top for the whole share.

6. **H.265 is not safe as a default.** LiveKit's server decides what a viewer decodes from the
   kind of browser, not from what it accepts. A Chromium viewer without H.265 decoding got no
   picture at all, never the H.264 backup.

Results with everything below in place (12 s windows; ±5 fps between runs):

| Codec | Idle | Game | Game + every thread busy | App CPU |
|---|---|---|---|---|
| Before: Automatic (VP9), 60 Hz capture, normal priority | 57 fps | 40–47 fps | 13 fps | — |
| **Automatic: H.264 on the GPU** | 60 fps | 54 fps | 48 fps | 0.8–1.0 core |
| VP9 | 60 fps | 53 fps | 54 fps | 1.2–1.5 cores |
| H.265 (chosen by hand) | 60 fps | 55 fps | 57 fps | 0.8–0.9 core |

On this 24-thread CPU, faster capture and the priority do most of it, for every codec. The GPU
encoder's share is the ~40 % less CPU, which decides it on a 6–8 core machine, and grows with
1440p captures (VP9 costs ~1.8× more there).

## Decision

- **Automatic at 60 fps (Motion) uses H.264 when the GPU encodes it**, else VP9. Chromium offers
  H.264 High only with a hardware encoder and has no software H.265 encoder, so the offered codecs
  tell. Text (30 fps) keeps AV1, else VP9.
- **Offers put H.264 High first**, in the payload list and in the attribute lines, so the media
  server picks it and LiveKit gives it the start bitrate. A browser without High is unchanged.
- **H.264 gets 25 % more bitrate** than the preset (VP9 and H.265 need fewer bits).
- **H.265 can be chosen** in Settings → Screen share, with H.264 as its backup codec; the hint says
  viewers need an H.265 decoder.
- **Capture polls at twice the preset's frame rate** (at most 120); `maxFramerate` keeps the sent
  rate at the preset's.
- **The desktop app runs at above-normal CPU priority during a call** (all its processes,
  re-applied every 5 s for processes Chromium starts later), and back to normal after.
- **The drawing overlay is on screen only while it has ink or draw mode is on**, hiding 1.5 s
  after the last stroke; its toolbar comes with it. Nobody drawing, nothing covers the game.

## Not done

- A native capture and encode engine like Discord's (game hooks, zero-copy GPU capture into the
  encoder). The remaining loss under a GPU-bound game is ~5 fps; revisit if the team still sees it.
- Hardware AV1: Chromium's WebRTC encodes AV1 in software, also with the flag above.

## Consequences

- Viewers decode H.264 on the GPU everywhere, so watching costs them less than VP9 did.
- `task bench:load` (Windows, ~8 minutes) repeats the measurements; it takes `BENCH_CODECS`,
  `BENCH_LOADS`, `BENCH_CPU_THREADS`, `BENCH_GAME_ITERS`, `BENCH_DESKTOP_ARGS`,
  `BENCH_VIEWER_ARGS` and `BENCH_HUB_BINARY` (a hub running from `bin/` locks that file).
