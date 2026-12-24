'use strict';

/* 画面 (static/app.js) から使う window.aquarium。これがあればデスクトップ版として動く */

const { contextBridge, ipcRenderer } = require('electron');

const on = channel => cb => { ipcRenderer.on(channel, (_e, value) => cb(value)); };

contextBridge.exposeInMainWorld('aquarium', {
  onStatus: on('aq:status'),
  onHello: on('aq:hello'),
  onSnapshot: on('aq:snap'),
  ready: () => ipcRenderer.send('aq:ready'),
  restart: () => ipcRenderer.send('aq:restart'),
  procDetail: pid => ipcRenderer.invoke('aq:proc', pid),
});
