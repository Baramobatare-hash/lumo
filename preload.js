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
  studio: {
    encoders: () => ipcRenderer.invoke('studio:encoders'),
    hasKey: () => ipcRenderer.invoke('studio:has-key'),
    setKey: (key) => ipcRenderer.invoke('studio:set-key', key),
    hotkeys: (enabled) => ipcRenderer.invoke('hotkeys:set', enabled),
    onHotkey: (cb) => ipcRenderer.on('hotkey', (_e, name) => cb(name)),
  },
  out: {
    start: (opts) => ipcRenderer.invoke('out:start', opts),
    chunk: (id, buf) => ipcRenderer.send('out:chunk', id, buf),
    stop: (id) => ipcRenderer.invoke('out:stop', id),
    clip: (seconds) => ipcRenderer.invoke('out:clip', seconds),
    onStatus: (cb) => ipcRenderer.on('out:status', (_e, m) => cb(m)),
    onEnded: (cb) => ipcRenderer.on('out:ended', (_e, m) => cb(m)),
  },
  overlays: {
    sync: (list) => ipcRenderer.invoke('ov:sync', list),
    reload: (id) => ipcRenderer.invoke('ov:reload', id),
    onFrame: (cb) => ipcRenderer.on('ov:frame', (_e, m) => cb(m)),
    onSound: (cb) => ipcRenderer.on('ov:sound', (_e, m) => cb(m)),
    onError: (cb) => ipcRenderer.on('ov:error', (_e, m) => cb(m)),
  },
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
  pad: {
    start: (kind) => ipcRenderer.invoke('pad:start', kind),
    stop: () => ipcRenderer.invoke('pad:stop'),
    state: (s) => ipcRenderer.send('pad:state', s),
    open: (what) => ipcRenderer.invoke('pad:open', what),
    onMsg: (cb) => ipcRenderer.on('pad:msg', (_e, m) => cb(m)),
  },
  flow: {
    start: () => ipcRenderer.invoke('flow:start'),
    stop: () => ipcRenderer.invoke('flow:stop'),
    frame: (m) => ipcRenderer.send('flow:frame', m),
    onMsg: (cb) => ipcRenderer.on('flow:msg', (_e, m) => cb(m)),
  },
});
