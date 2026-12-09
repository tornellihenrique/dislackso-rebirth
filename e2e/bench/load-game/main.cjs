// A stand-in for a game: its own process, full screen in front, a GPU-bound shader.
// `--iters` sets how hard each pixel works; the page shows its own frame rate.
const { app, BrowserWindow } = require('electron');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');

const iters = process.argv.find((a) => a.startsWith('--iters='))?.split('=')[1] ?? '1500';
// On laptops with two GPUs, the one a game would use.
app.commandLine.appendSwitch('force_high_performance_gpu');

app.whenReady().then(async () => {
  const html = readFileSync(join(__dirname, 'game.html'));
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const win = new BrowserWindow({
    fullscreen: true,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL(`http://127.0.0.1:${String(port)}/?iters=${iters}`);
  setInterval(() => {
    win.webContents
      .executeJavaScript('window.gameFps ?? 0')
      .then((fps) => process.stdout.write(`fps ${String(fps)}\n`))
      .catch(() => undefined);
  }, 1000);
});
