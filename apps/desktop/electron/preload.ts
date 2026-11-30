import { contextBridge, ipcRenderer } from 'electron';

/**
 * The renderer is the same web app the browser gets, so it needs very little
 * from the shell. This bridge exposes the API URL and a small helper for
 * opening external links.
 */
contextBridge.exposeInMainWorld('clipforge', {
  apiUrl: () => ipcRenderer.invoke('clipforge:api-url') as Promise<string>,
  platform: process.platform,
});
