import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { chromium, expect, test, type ElectronApplication, type Page } from '@playwright/test';

import { launchDesktop, newUserData } from '../desktop/launch';
import { SETUP_TOKEN, signIn } from '../tests/fixtures';
import { BENCH_PASSWORD, createBench, type Account, type Bench } from './instance';
import { received, sent, snapshot, sourceFps, treeCpu, type OutLayer } from './measure';

// Screen sharing while a game runs (task bench:load, Windows only): the
// desktop app shares this machine's screen through the bench hub, a browser
// watches in focus, and a stand-in game covers the screen in front, with
// a CPU burner for the game's other threads.

const WARMUP_MS = 12_000;
const WINDOW_MS = 12_000;
/** Shader work per pixel: about a full RTX 5070 laptop GPU at 2560×1600, ~35 fps. */
const GAME_ITERS = process.env.BENCH_GAME_ITERS ?? '1500';
const CPU_THREADS = Number(process.env.BENCH_CPU_THREADS ?? 16);
const CODECS = (process.env.BENCH_CODECS ?? 'auto,vp9,h264,h265').split(',');
const LOADS = (process.env.BENCH_LOADS ?? 'idle,game,game+cpu').split(',');
const PRESET = process.env.BENCH_PRESET ?? '1440p60';
/** Extra Chromium switches for the desktop app, to compare capture paths. */
const DESKTOP_ARGS = (process.env.BENCH_DESKTOP_ARGS ?? '').split(' ').filter(Boolean);

const gameDir = fileURLToPath(new URL('./load-game/', import.meta.url));
const burnScript = fileURLToPath(new URL('./burn.mjs', import.meta.url));
const electronPath = createRequire(
  fileURLToPath(new URL('../../apps/desktop/package.json', import.meta.url)),
)('electron') as string;

let base: URL;
let bench: Bench;
const report: string[] = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
  test.skip(process.platform !== 'win32', 'shares the real screen with the desktop app');
  base = new URL(baseURL ?? '');
  bench = await createBench(base, SETUP_TOKEN, 1);
});

test.afterAll(() => {
  const dir = new URL('../bench-results/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  writeFileSync(new URL(`load-${stamp}.md`, dir), report.join('\n') + '\n');
  console.log(report.join('\n'));
});

function account(i: number): Account {
  const a = bench.accounts[i];
  if (!a) throw new Error(`no bench account ${String(i)}`);
  return a;
}

function cookieOf(who: Account) {
  const eq = who.cookie.indexOf('=');
  return { name: who.cookie.slice(0, eq), value: who.cookie.slice(eq + 1), url: base.origin };
}

/** Ends a process this bench started, with its children; nothing else. */
function stop(p: ChildProcess | undefined) {
  if (p?.pid !== undefined) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F']);
}

interface Load {
  game: ChildProcess | undefined;
  burner: ChildProcess | undefined;
  gameFps: number[];
}

/** idle covers the screen with a light scene; game is GPU-bound; game+cpu also burns cores. */
async function startLoad(kind: string): Promise<Load> {
  const iters = kind === 'idle' ? '1' : GAME_ITERS;
  const game = spawn(electronPath, [gameDir, `--iters=${iters}`], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const load: Load = { game, burner: undefined, gameFps: [] };
  game.stdout.on('data', (chunk: Buffer) => {
    for (const m of chunk.toString().matchAll(/fps (\d+)/g)) load.gameFps.push(Number(m[1]));
  });
  if (kind.includes('cpu')) {
    load.burner = spawn(process.execPath, [burnScript, String(CPU_THREADS)], { stdio: 'ignore' });
  }
  await new Promise((r) => setTimeout(r, 6000));
  return load;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};
const size = (l: { width: number; height: number }) => `${String(l.width)}×${String(l.height)}`;
const layer = (l: OutLayer | undefined) =>
  l ? `${size(l)} ${String(l.fps)} fps ${String(l.kbps)} kbps` : '—';

/** Keeps the page's peer connections on window.__pcs, for measure.ts. */
function trackPeerConnections() {
  const pcs: RTCPeerConnection[] = [];
  (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = pcs;
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super(config);
      pcs.push(this);
    }
  };
}

async function openSharer(codec: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchDesktop(
    { DSX_INSTANCE_URL: base.origin, DSX_USER_DATA: newUserData() },
    DESKTOP_ARGS,
  );
  const page = await app.firstWindow();
  await page.addInitScript(trackPeerConnections);
  await page.addInitScript(
    (data) => {
      localStorage.setItem('dsx.share', JSON.stringify({ v: 1, data }));
    },
    { preset: PRESET, codec, autoFocus: true, selfPreview: false, statsOverlay: false },
  );
  await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  await signIn(page, account(0).username, BENCH_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`${base.origin}/channels/${bench.guildId}/${bench.channelId}`);
  await page.getByRole('button', { name: 'Join voice' }).click();
  await expect(page.getByTestId('voice-panel')).toContainText('Voice connected', {
    timeout: 20_000,
  });
  await page.getByTestId('stage').getByRole('button', { name: 'Share your screen' }).click();
  const picker = page.getByRole('dialog', { name: 'Share your screen' });
  await expect(picker.getByRole('listitem').first().locator('img')).toBeVisible({
    timeout: 15_000,
  });
  await picker.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(page.getByTestId('stage').getByRole('button', { name: 'Stop sharing' })).toBeVisible(
    { timeout: 15_000 },
  );
  return { app, page };
}

test('a 1440p60 share from the desktop app while a game runs', async () => {
  test.setTimeout(30 * 60_000);
  const viewerBrowser = await chromium.launch({
    headless: false,
    args: [
      '--enable-gpu',
      '--ignore-gpu-blocklist',
      '--use-angle=d3d11',
      ...(process.env.BENCH_VIEWER_ARGS ?? '').split(' ').filter(Boolean),
    ],
  });
  const context = await viewerBrowser.newContext({
    baseURL: base.origin,
    viewport: { width: 2560, height: 1440 },
    locale: 'en-US',
  });
  await context.addCookies([cookieOf(account(1))]);
  await context.addInitScript(trackPeerConnections);
  const viewer = await context.newPage();
  await viewer.goto(`/channels/${bench.guildId}/${bench.channelId}`);
  await viewer.getByRole('button', { name: 'Join voice' }).click();
  await expect(viewer.getByTestId('voice-panel')).toContainText('Voice connected', {
    timeout: 20_000,
  });
  await viewer.evaluate(() => {
    document.title = 'viewer';
  });

  report.push(
    `## ${PRESET} share from the desktop app while a game runs${DESKTOP_ARGS.length > 0 ? ` (${DESKTOP_ARGS.join(' ')})` : ''}`,
    '',
    `Measured ${String(WINDOW_MS / 1000)} s after ${String(WARMUP_MS / 1000)} s of warm-up. The stand-in game covers the shared screen in front (${GAME_ITERS} shader iterations per pixel); "+cpu" also keeps ${String(CPU_THREADS)} threads busy. The viewer is a browser on the same machine, in focus. Sharer CPU is the desktop app's process tree, in cores.`,
    '',
    '| Codec | Load | Game | Encoder | Captured | Sent: full layer | Received | Freezes | Sharer CPU | Limited by |',
    '|---|---|---|---|---|---|---|---|---|---|',
  );
  // What the game does without a share, to see what sharing costs it.
  for (const kind of LOADS.filter((k) => k !== 'idle')) {
    const load = await startLoad(kind);
    await viewer.waitForTimeout(WARMUP_MS);
    load.gameFps.length = 0;
    await viewer.waitForTimeout(WINDOW_MS);
    stop(load.game);
    stop(load.burner);
    report.push(`| no share | ${kind} | ${String(median(load.gameFps))} fps | | | | | | | |`);
    console.log(report.at(-1));
    await viewer.waitForTimeout(3000);
  }
  for (const codec of CODECS) {
    const sharer = await openSharer(codec);
    await expect(viewer.getByTestId('share-tile')).toHaveAttribute('data-video', 'true', {
      timeout: 20_000,
    });
    // The bandwidth estimate ramps up before the full layer is sent.
    await viewer.waitForTimeout(10_000);
    if (process.env.BENCH_NO_OVERLAY) {
      await sharer.app.evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (w.webContents.getURL().includes('/overlay/')) w.destroy();
        }
      });
    }
    const sharerPid = sharer.app.process().pid ?? 0;
    for (const kind of LOADS) {
      const load = await startLoad(kind);
      await viewer.waitForTimeout(WARMUP_MS);
      load.gameFps.length = 0;
      const c0 = { cpu: treeCpu(sharerPid), at: Date.now() };
      const [s0, v0] = await Promise.all([snapshot(sharer.page), snapshot(viewer)]);
      await viewer.waitForTimeout(WINDOW_MS);
      const [s1, v1] = await Promise.all([snapshot(sharer.page), snapshot(viewer)]);
      const cores = (treeCpu(sharerPid) - c0.cpu) / ((Date.now() - c0.at) / 1000);
      stop(load.game);
      stop(load.burner);
      const layers = sent(s0, s1);
      const full = layers.find((l) => l.active && l.fps > 0) ?? layers[0];
      const inbound = received(v0, v1).sort((a, b) => b.width - a.width)[0];
      report.push(
        `| ${codec} (${full?.codec.replace('video/', '') ?? '?'}) | ${kind} | ${kind === 'idle' ? '—' : `${String(median(load.gameFps))} fps`} | ${full?.encoder ?? ''} | ${String(sourceFps(s0, s1))} fps | ${layer(full)} | ${inbound ? `${size(inbound)} ${String(inbound.fps)} fps` : '—'} | ${String(inbound?.freezes ?? 0)} | ${cores.toFixed(2)} | ${full?.limitation ?? ''} |`,
      );
      console.log(report.at(-1));
      await viewer.waitForTimeout(3000);
    }
    await sharer.app.close();
    await expect(viewer.getByTestId('share-tile')).toBeHidden({ timeout: 20_000 });
  }
  report.push('');
  await viewerBrowser.close();
});
