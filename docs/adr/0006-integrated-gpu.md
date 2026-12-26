# ADR 0006: The desktop app uses the integrated graphics card

- Status: accepted
- Date: 2026-12-26

## Context

After [ADR 0005](0005-hardware-encoding-for-games.md), shares still fell apart with some real games,
in a way the owner pinned down: with a heavy game focused, a friend's screen in their own Dislackso
and their own share both dropped to a few frames a second; focusing Dislackso, with the game still
at 60 fps, brought them back. G-Sync off and sharing the game's window changed nothing.

`task bench:load`'s stand-in games never showed it: their frame rates held at 55–60 fps focused or
not. What they lacked was **video memory**. `task bench:memory` puts the desktop app in half the
screen next to a DirectX stand-in (`e2e/bench/dxgame`) whose textures go 200 MB past the free
memory of an 8 GB RTX 5070 laptop GPU, and measures with the game focused, then the app.

## Findings

- With the game focused, the app decoded 10 and drew 5 of a friend's 60 fps, and sent 9 fps of its
  own share; with the app focused, it drew 60. Once the card's memory is full, Windows keeps the
  focused program's data in it and moves everyone else's to RAM; the app's GPU process needs only
  ~90 MB, but waits for it on every frame.
- Raising the app's GPU scheduling priority (D3DKMT HIGH or REALTIME) and reserving video memory
  for its GPU process (up to 1.5 GB) did not help reliably; differences were within the noise of a
  thrashing card.
- **On the integrated graphics card, the app has its own memory** (a share of RAM), which the game
  does not touch, and the card sits idle while the game runs. The app then decoded 59 and drew
  46 fps with the game focused, and the game ran faster too, no longer competing with the app.
  Encoding still goes to the main card's NVENC: Media Foundation offers it whatever card draws.
- Without memory pressure, the integrated card costs nothing: sharing an idle screen gave 55 fps
  (57 on the main card), sharing next to a GPU-bound game 46 fps (38), at 0.8 cores (0.95).

| Game focused, video memory full | Main card | Integrated card |
|---|---|---|
| Watching a 60 fps share: decoded / drawn | 10 / 5 fps | 59 / 46 fps |
| Sharing: sent (the game ran at 11–13 fps) | 9 fps | 19 fps |

## Decision

- The desktop app starts with Chromium's `force_low_power_gpu`: on a computer with two graphics
  cards it draws, decodes and captures on the integrated one. With one card nothing changes.
- **Settings → Desktop → Graphics** turns it off, for computers whose integrated card is too weak;
  the choice is kept in `graphics.json` in the app's data folder, read before Chromium starts, and
  applies after a restart, which the page offers.

## Consequences

- Browsers are not affected: only the desktop app chooses its card.
- A PC with one graphics card still shares it with the game; the settings page cannot help there.
  Lowering the game's texture quality until its memory fits does.
- `task bench:memory` (Windows with an NVIDIA card, Rust to build the stand-in) repeats the
  measurements; `BENCH_MAIN_GPU=1` measures the app on the main card.
