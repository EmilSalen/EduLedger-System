/* EduLedger — page screenshot capture (dev aid)
   Boots a window with the REAL main-process setup (IPC handlers + preload),
   walks each hash route, and saves PNGs to /shots. With the preload active
   the pages hit the live MySQL database through the IPC bridge.
   Run: npm run shoot */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const { register } = require('./../src/main/ipc/register');
const database = require('./../src/main/database');

const PAGES = [
  'dashboard', 'donors', 'donations', 'inventory', 'beneficiaries',
  'distributions', 'blockchain', 'reports', 'settings',
];

async function capture() {
  register();

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const indexPath = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
  await win.loadFile(indexPath);
  await win.webContents.executeJavaScript('1'); // settle

  const dir = path.join(__dirname, '..', 'shots');
  fs.mkdirSync(dir, { recursive: true });

  for (const name of PAGES) {
    await win.webContents.executeJavaScript(`location.hash = '#/${name}'; undefined`);
    await new Promise((r) => setTimeout(r, 900));
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
    console.log('captured', name);
  }

  win.destroy();
}

app.whenReady()
  .then(capture)
  .then(async () => { await database.close().catch(() => {}); await app.quit(); })
  .catch(async (err) => {
    console.error(err);
    await database.close().catch(() => {});
    app.quit(1);
  });
