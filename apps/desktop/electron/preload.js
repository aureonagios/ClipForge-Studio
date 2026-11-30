"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
/**
 * The renderer is the same web app the browser gets, so it needs very little
 * from the shell. This bridge exposes the API URL and a small helper for
 * opening external links.
 */
electron_1.contextBridge.exposeInMainWorld('clipforge', {
    apiUrl: () => electron_1.ipcRenderer.invoke('clipforge:api-url'),
    platform: process.platform,
});
