'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('flowApi', {
  onLayout: (cb) => ipcRenderer.on('comment-flow:layout', (_e, payload) => cb(payload)),
  onComment: (cb) => ipcRenderer.on('comment-flow:comment', (_e, payload) => cb(payload)),
  onClear: (cb) => ipcRenderer.on('comment-flow:clear', () => cb()),
});
