'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  toggleFullscreen: () => ipcRenderer.invoke('win:toggle-fullscreen'),
  setFullscreen: (v) => ipcRenderer.invoke('win:set-fullscreen', v),
  setOnTop: (v) => ipcRenderer.invoke('win:ontop', v),
  preventSleep: (v) => ipcRenderer.invoke('power:block', v),
  saveScreenshot: (buf) => ipcRenderer.invoke('shot:save', buf),
  recStart: (ext) => ipcRenderer.invoke('rec:start', ext),
  recChunk: (id, buf) => ipcRenderer.invoke('rec:chunk', id, buf),
  recStop: (id, discard) => ipcRenderer.invoke('rec:stop', id, !!discard),
  showInFolder: (file) => ipcRenderer.invoke('shell:show', file),
  onFullscreen: (cb) => ipcRenderer.on('win:fullscreen', (_e, v) => cb(v)),
  update: {
    version: () => ipcRenderer.invoke('app:version'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    open: (url) => ipcRenderer.invoke('update:open', url),
    onProgress: (cb) => ipcRenderer.on('update:progress', (_e, m) => cb(m)),
  },
  audio: {
    list: () => ipcRenderer.invoke('audio:list'),
    start: (opts) => ipcRenderer.invoke('audio:start', opts),
    stop: () => ipcRenderer.invoke('audio:stop'),
    volume: (gain) => ipcRenderer.invoke('audio:volume', gain),
    onEvent: (cb) => ipcRenderer.on('audio:event', (_e, m) => cb(m)),
  },
  relay: {
    info: () => ipcRenderer.invoke('relay:info'),
    save: (o) => ipcRenderer.invoke('relay:save', o),
    clear: () => ipcRenderer.invoke('relay:clear'),
    pass: () => ipcRenderer.invoke('relay:pass'),
  },
  link: {
    info: () => ipcRenderer.invoke('link:info'),
    login: () => ipcRenderer.invoke('link:login'),
    pair: (o) => ipcRenderer.invoke('link:pair', o),
    forget: () => ipcRenderer.invoke('link:forget'),
    connect: () => ipcRenderer.invoke('link:connect'),
    disconnect: () => ipcRenderer.invoke('link:disconnect'),
    pin: (s) => ipcRenderer.invoke('link:pin', s),
    input: (s) => ipcRenderer.send('link:input', s),
    onMsg: (cb) => ipcRenderer.on('link:msg', (_e, m) => cb(m)),
    power: {
      info: () => ipcRenderer.invoke('power:info'),
      set: (o) => ipcRenderer.invoke('power:set', o),
      wake: () => ipcRenderer.invoke('power:wake'),
      sleep: () => ipcRenderer.invoke('power:sleep'),
      onMsg: (cb) => ipcRenderer.on('power:msg', (_e, m) => cb(m)),
    },
  },
  flow: {
    start: () => ipcRenderer.invoke('flow:start'),
    stop: () => ipcRenderer.invoke('flow:stop'),
    frame: (m) => ipcRenderer.send('flow:frame', m),
    onMsg: (cb) => ipcRenderer.on('flow:msg', (_e, m) => cb(m)),
  },
});
