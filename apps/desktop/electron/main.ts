import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

const here = __dirname;

/** Where the ClipForge API lives. Override with CLIPFORGE_API_URL. */
const API_URL = (process.env.CLIPFORGE_API_URL ?? 'http://127.0.0.1:4318').replace(/\/$/, '');

/** Video extensions ClipForge can cut. */
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm', 'm4v'];

/** Deep-link scheme registered by the Windows installer. */
const DEEP_LINK_SCHEME = 'clipforge';

let win: BrowserWindow | null = null;

/** Videos handed to us by Windows (file association) or by a deep link. */
const pendingUploads: string[] = [];

/**
 * Windows gives the installer a file association, so "Open with → ClipForge
 * Studio" launches the app with the video path in argv. Linux and macOS pass
 * the same information differently, so the lookup is platform aware.
 */
function videoPathFromArgv(argv: string[]): string | null {
  const args = argv.slice(app.isPackaged ? 1 : 2);
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    const ext = path.extname(arg).toLowerCase().replace(/^\./, '');
    if (!VIDEO_EXTENSIONS.includes(ext)) continue;
    if (existsSync(arg)) return arg;
  }
  return null;
}

/** `clipforge://import?path=C:\videos\clip.mp4` → the path, if there is one. */
function pathFromDeepLink(url: string): string | null {
  try {
    const parsed = new URL(url);
    const raw = parsed.searchParams.get('path');
    if (!raw) return null;
    const decoded = decodeURIComponent(raw);
    return existsSync(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Push a video into the API as a new source. */
async function uploadVideoFile(file: string): Promise<void> {
  try {
    await fetch(`${API_URL}/api/sources/upload?name=${encodeURIComponent(path.basename(file))}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: readFileSync(file),
    });
    win?.reload();
  } catch {
    /* the API may not be up yet — the window reports it */
  }
}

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
    const device = (await res.json()) as { id: string };
    const timer = setInterval(() => {
      void fetch(`${API_URL}/api/devices/${device.id}/heartbeat`, { method: 'POST' }).catch(() => {});
    }, 30_000);
    timer.unref();
  } catch {
    /* the API may not be up yet — the window reports it */
  }
}

/** Anything Windows handed us before the window existed is uploaded now. */
async function flushPendingUploads(): Promise<void> {
  while (pendingUploads.length > 0) {
    const file = pendingUploads.shift();
    if (file) await uploadVideoFile(file);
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
                filters: [{ name: 'Video', extensions: VIDEO_EXTENSIONS }],
              })
              .then(async ({ canceled, filePaths }) => {
                if (canceled || !filePaths[0]) return;
                await uploadVideoFile(filePaths[0]);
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

/**
 * One window per user. On Windows the second launch (for example from the
 * file association) hands its arguments to the running instance instead of
 * opening a second window.
 */
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const file = videoPathFromArgv(argv);
    if (file) {
      void uploadVideoFile(file);
    }
  });

  // `clipforge://import?path=…` — the link a browser or a message hands us.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    const file = pathFromDeepLink(url);
    if (file) void uploadVideoFile(file);
  });

  void app.whenReady().then(() => {
    // Windows file association: the installer can point .mp4/.mov/.mkv at us.
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    } else {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
    }

    const fromArgv = videoPathFromArgv(process.argv);
    if (fromArgv) pendingUploads.push(fromArgv);

    createWindow();
    buildMenu();
    void registerDevice();
    void flushPendingUploads();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

ipcMain.handle('clipforge:api-url', () => API_URL);
