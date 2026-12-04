/* ==========================================================================
   EduLedger — Electron main process
   Owns the app lifecycle and the BrowserWindow. The renderer is pure UI;
   database and blockchain services will be attached in later stages.
   ========================================================================== */

const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

const { register } = require('./ipc/register');

const isDev = !app.isPackaged;

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: '#f4f6fa',
    title: 'EduLedger',
    icon: path.join(__dirname, '../../assets/icon.png'), // optional; harmless if missing
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));

  win.once('ready-to-show', () => win.show());

  // Open external links in the system browser, never in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (isDev) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  return win;
}

app.whenReady().then(() => {
  register();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('quit', () => {
  // close the SQLite connection before Electron tears down
  require('./database').close().catch(() => {});
});
