import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type ElectronApplication,
  type Page,
} from '@playwright/test';

import { launchDesktop, newUserData } from '../desktop/launch';
import { SETUP_TOKEN, signIn } from '../tests/fixtures';
import { installFakeScreen, type Scene } from './fake-screen';
import { BENCH_PASSWORD, createBench, type Account, type Bench } from './instance';

// A call next to a game that fills the graphics card's memory (task
// bench:memory, Windows): the desktop app is in the right half of the screen,
// a DirectX stand-in game (dxgame, built with cargo) in the left half, first
// with the game focused, then with the app focused, as after Alt+Tab.

const WINDOW_MS = 6000;
/** Shader work per pixel for half a 1080p screen: a full RTX 5070 laptop GPU at ~60 fps. */
const GAME_ITERS = process.env.BENCH_DX_ITERS ?? '3000';
/** How far past the free video memory the game's textures go, MB. */
const OVERSHOOT_MB = Number(process.env.BENCH_OVERSHOOT_MB ?? 200);
/** The app on the main graphics card, as before ADR 0006, instead of the integrated one. */
const MAIN_GPU = process.env.BENCH_MAIN_GPU !== undefined;

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const GAME = here('./dxgame/target/release/dxgame.exe');

let base: URL;
let bench: Bench;
const report: string[] = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
  test.skip(process.platform !== 'win32', 'runs the desktop app next to a DirectX game');
  base = new URL(baseURL ?? '');
  bench = await createBench(base, SETUP_TOKEN, 1);
  report.push(
    `# A call next to a game that fills video memory (app on the ${MAIN_GPU ? 'main' : 'integrated'} graphics card)`,
    '',
    `The game's textures go ${String(OVERSHOOT_MB)} MB past the free video memory. Measured ${String(WINDOW_MS / 1000)} s each.`,
    '',
  );
});

test.afterAll(() => {
  const dir = new URL('../bench-results/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  writeFileSync(new URL(`memory-${stamp}.md`, dir), report.join('\n') + '\n');
  console.log(report.join('\n'));
});

function account(i: number): Account {
  const a = bench.accounts[i];
  if (!a) throw new Error(`no bench account ${String(i)}`);
  return a;
}

async function signedIn(context: BrowserContext, who: Account): Promise<void> {
  const eq = who.cookie.indexOf('=');
  await context.addCookies([
    { name: who.cookie.slice(0, eq), value: who.cookie.slice(eq + 1), url: base.origin },
  ]);
}

function powershell(file: string, ...args: string[]): string {
  const r = spawnSync('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    here(file),
    ...args,
  ]);
  return r.stdout.toString().trim();
}

/** Ends a process this bench started, with its children; nothing else. */
function stop(p: ChildProcess | undefined) {
  if (p?.pid !== undefined) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F']);
}

/** Keeps the page's peer connections, for their stats. */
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

interface Counters {
  readonly captured: number;
  readonly sent: number;
  readonly decoded: number;
  readonly drawn: number;
  readonly at: number;
  readonly encoder: string;
}

/** Cumulative frames of the page's shares: captured and sent, decoded, and drawn on screen. */
function counters(page: Page): Promise<Counters> {
  return page.evaluate(async () => {
    const w = window as unknown as { __pcs: RTCPeerConnection[]; __drawn?: number };
    if (w.__drawn === undefined) {
      w.__drawn = 0;
      const count = () => {
        const video = [
          ...document.querySelectorAll<HTMLVideoElement>('[data-testid="share-tile"] video'),
        ].sort((a, b) => b.videoWidth - a.videoWidth)[0];
        if (!video) {
          setTimeout(count, 200);
          return;
        }
        let last: number | undefined;
        const onFrame = (_now: number, m: VideoFrameCallbackMetadata) => {
          w.__drawn = (w.__drawn ?? 0) + (last === undefined ? 1 : m.presentedFrames - last);
          last = m.presentedFrames;
          if (video.isConnected) video.requestVideoFrameCallback(onFrame);
          else count();
        };
        video.requestVideoFrameCallback(onFrame);
      };
      count();
    }
    let captured = 0;
    let sent = 0;
    let decoded = 0;
    let encoder = '';
    for (const pc of w.__pcs) {
      (await pc.getStats()).forEach((s: Record<string, unknown>) => {
        if (s.kind !== 'video') return;
        if (s.type === 'media-source') captured = Math.max(captured, Number(s.frames ?? 0));
        if (s.type === 'inbound-rtp') decoded = Math.max(decoded, Number(s.framesDecoded ?? 0));
        if (s.type === 'outbound-rtp' && Number(s.framesEncoded ?? 0) >= sent) {
          sent = Number(s.framesEncoded ?? 0);
          encoder = typeof s.encoderImplementation === 'string' ? s.encoderImplementation : '';
        }
      });
    }
    return { captured, sent, decoded, drawn: w.__drawn, at: performance.now(), encoder };
  });
}

async function openApp(): Promise<{ app: ElectronApplication; page: Page; focus: () => void }> {
  const userData = newUserData();
  if (MAIN_GPU) writeFileSync(join(userData, 'graphics.json'), '{"integrated":false}');
  const app = await launchDesktop({ DSX_INSTANCE_URL: base.origin, DSX_USER_DATA: userData });
  const page = await app.firstWindow();
  await page.addInitScript(trackPeerConnections);
  await page.addInitScript(() => {
    localStorage.setItem(
      'dsx.share',
      JSON.stringify({ v: 1, data: { preset: '1080p60', codec: 'auto', selfPreview: false } }),
    );
  });
  await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  await signIn(page, account(1).username, BENCH_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`${base.origin}/channels/${bench.guildId}/${bench.channelId}`);
  await page.getByRole('button', { name: 'Join voice' }).click();
  await expect(page.getByTestId('voice-panel')).toContainText('Voice connected', {
    timeout: 20_000,
  });
  const hwnd = await app.evaluate(({ BrowserWindow, screen }) => {
    const { bounds } = screen.getPrimaryDisplay();
    const win = BrowserWindow.getAllWindows().find(
      (w) => !w.webContents.getURL().includes('/overlay/'),
    );
    win?.setBounds({
      x: bounds.x + bounds.width / 2,
      y: bounds.y,
      width: bounds.width / 2,
      height: bounds.height,
    });
    return win ? win.getNativeWindowHandle().readBigUInt64LE().toString() : '0';
  });
  return { app, page, focus: () => void powershell('./focus.ps1', '-Hwnd', hwnd) };
}

/** Joins from a browser without the GPU, which a game cannot slow. */
async function openBrowser(): Promise<{ page: Page; close: () => Promise<void> }> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  const context = await browser.newContext({
    baseURL: base.origin,
    locale: 'en-US',
    viewport: { width: 1920, height: 1080 },
  });
  await signedIn(context, account(0));
  await context.addInitScript(trackPeerConnections);
  const scene: Scene = 'motion';
  await context.addInitScript(installFakeScreen, scene);
  await context.addInitScript(() => {
    localStorage.setItem(
      'dsx.share',
      JSON.stringify({ v: 1, data: { preset: '1080p60', codec: 'vp9' } }),
    );
  });
  const page = await context.newPage();
  await page.goto(`/channels/${bench.guildId}/${bench.channelId}`);
  await page.getByRole('button', { name: 'Join voice' }).click();
  await expect(page.getByTestId('voice-panel')).toContainText('Voice connected', {
    timeout: 20_000,
  });
  return { page, close: () => browser.close() };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const rate = (n: number, ms: number) => String(Math.round((n / ms) * 10_000) / 10);

/** Runs the game, measures with it in front and then with the app in front. */
async function besideGame(
  app: ElectronApplication,
  focus: () => void,
  measure: () => Promise<string>,
): Promise<void> {
  const screen = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds);
  const gpu = await app.evaluate(
    ({ app }) => app.getAppMetrics().find((m) => m.type === 'GPU')?.pid ?? 0,
  );
  const free = Number(
    spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'])
      .stdout.toString()
      .trim(),
  );
  const textures = String(Math.round((free + OVERSHOOT_MB) / 64) * 64);
  const half = `0,0,${String(Math.round(screen.width / 2))},${String(screen.height)}`;
  const game = spawn(GAME, [GAME_ITERS, '300', 'borderless', 'vsync', half, textures, textures], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const fps: number[] = [];
  game.stdout.on('data', (chunk: Buffer) => {
    for (const m of chunk.toString().matchAll(/fps (\d+)/g)) fps.push(Number(m[1]));
  });
  await new Promise((r) => setTimeout(r, 4000));
  report.push(
    `App's GPU process: ${powershell('./vram.ps1', '-Pids', String(gpu)).replace(/\r?\n/g, '; ')}`,
    '',
  );
  for (const [label, act] of [
    ['game focused', () => undefined],
    ['app focused', focus],
  ] as const) {
    act();
    await new Promise((r) => setTimeout(r, 1500));
    fps.length = 0;
    const result = await measure();
    report.push(`| ${label} | ${String(median(fps))} fps | ${result} |`);
    console.log(report.at(-1));
  }
  stop(game);
  await new Promise((r) => setTimeout(r, 1500));
}

test('watching a 60 fps share', async () => {
  test.setTimeout(3 * 60_000);
  const friend = await openBrowser();
  await friend.page
    .getByTestId('stage')
    .getByRole('button', { name: 'Share your screen' })
    .first()
    .click();
  const { app, page, focus } = await openApp();
  await expect(page.locator('[data-testid="share-tile"][data-video="true"]')).toBeVisible({
    timeout: 20_000,
  });
  await counters(page);
  await page.waitForTimeout(3000);
  report.push(
    '## Watching a 1080p60 share',
    '',
    '| | Game | Decoded | Drawn |',
    '|---|---|---|---|',
  );
  await besideGame(app, focus, async () => {
    const a = await counters(page);
    await page.waitForTimeout(WINDOW_MS);
    const b = await counters(page);
    const ms = b.at - a.at;
    return `${rate(b.decoded - a.decoded, ms)} fps | ${rate(b.drawn - a.drawn, ms)} fps`;
  });
  report.push('');
  await app.close();
  await friend.close();
});

test('sharing the screen', async () => {
  test.setTimeout(3 * 60_000);
  const { app, page, focus } = await openApp();
  const friend = await openBrowser();
  await page
    .getByTestId('stage')
    .getByRole('button', { name: 'Share your screen' })
    .first()
    .click();
  const picker = page.getByRole('dialog', { name: 'Share your screen' });
  await expect(picker.getByRole('listitem').first().locator('img')).toBeVisible({
    timeout: 15_000,
  });
  await picker.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(friend.page.locator('[data-testid="share-tile"][data-video="true"]')).toBeVisible({
    timeout: 20_000,
  });
  await counters(friend.page);
  await page.waitForTimeout(3000);
  report.push(
    '## Sharing the screen the game is on',
    '',
    '| | Game | Captured | Sent | Friend decoded | Encoder |',
    '|---|---|---|---|---|---|',
  );
  await besideGame(app, focus, async () => {
    const [a, fa] = [await counters(page), await counters(friend.page)];
    await page.waitForTimeout(WINDOW_MS);
    const [b, fb] = [await counters(page), await counters(friend.page)];
    const ms = b.at - a.at;
    const encoder =
      /\(([^()]+(?:\([^()]*\))?)/.exec(b.encoder.replace('SimulcastEncoderAdapter ', ''))?.[1] ??
      b.encoder;
    return `${rate(b.captured - a.captured, ms)} fps | ${rate(b.sent - a.sent, ms)} fps | ${rate(fb.decoded - fa.decoded, fb.at - fa.at)} fps | ${encoder}`;
  });
  report.push('');
  await app.close();
  await friend.close();
});
