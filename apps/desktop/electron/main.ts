import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

const here = __dirname;

/** Where the ClipForge API lives. Override with CLIPFORGE_API_URL. */
const API_URL = (process.env.CLIPFORGE_API_URL ?? 'http://127.0.0.1:4318').replace(/\/$/, '');

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#eceff4',
    title: 'ClipForge Studio',
    show: false,
    webPreferences: {
      preload: path.join(here, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.once('ready-to-show', () => win?.show());

  // The API serves the built dashboard, so a single origin covers the UI,
  // the REST endpoints and the rendered media.
  void win.loadURL(API_URL).catch(() => {
    void dialog.showMessageBox({
      type: 'error',
      title: 'ClipForge API unreachable',
      message: `Could not reach ${API_URL}.`,
      detail:
        'Start the API with "npm run start" in the ClipForge folder, then set ' +
        'CLIPFORGE_API_URL if it runs somewhere else.',
      buttons: ['OK'],
    });
  });

  // External links open in the user's browser, not inside the shell.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** Register this machine with the API so the dashboard can show it. */
async function registerDevice(): Promise<void> {
  try {
    const res = await fetch(`${API_URL}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: process.env.CLIPFORGE_DEVICE_NAME ?? hostname(),
        platform: process.platform === 'win32' ? 'windows' : process.platform,
      }),
    });
    if (!res.ok) return;
    const device = (await res.json()) as { id: string; token: string };
    const timer = setInterval(() => {
      void fetch(`${API_URL}/api/devices/${device.id}/heartbeat`, {
        method: 'POST',
        headers: { 'X-Device-Token': device.token },
      }).catch(() => {});
    }, 30_000);
    timer.unref();
  } catch {
    /* the API may not be up yet — the window reports it */
  }
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open video…',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            void dialog
              .showOpenDialog({
                properties: ['openFile'],
                filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v'] }],
              })
              .then(async ({ canceled, filePaths }) => {
                if (canceled || !filePaths[0]) return;
                const file = filePaths[0];
                await fetch(`${API_URL}/api/sources/upload?name=${encodeURIComponent(file)}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/octet-stream' },
                  body: readFileSync(file),
                }).catch(() => {});
                win?.reload();
              });
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Open API in browser', click: () => void shell.openExternal(API_URL) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

void app.whenReady().then(() => {
  createWindow();
  buildMenu();
  void registerDevice();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('clipforge:api-url', () => API_URL);
