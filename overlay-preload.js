'use strict';
// Preload браузерных источников: перехватывает звук виджетов (алерты донатов, TTS),
// чтобы Lumo свела его в эфир и в колонки. Сам виджет при этом звучит «внутри» без вывода.
const { ipcRenderer, webFrame } = require('electron');

const inject = `(() => {
  if (window.__novaAudio) return;
  window.__novaAudio = true;
  const post = (m, transfer) => window.postMessage({ __nova_audio: m }, '*', transfer || []);
  // Событие play срабатывает и для play(), и для autoplay. Окно источника заглушено целиком,
  // поэтому здесь ничего не звучит — звук скачиваем и отдаём в Lumo.
  document.addEventListener('play', async (e) => {
    const el = e.target;
    if (!(el instanceof HTMLMediaElement) || el.muted || el.volume === 0) return;
    try {
      const src = el.currentSrc || el.src;
      if (!src) return;
      if (src.startsWith('blob:') || src.startsWith('data:')) {
        const buf = await (await fetch(src)).arrayBuffer();
        post({ buf, vol: el.volume }, [buf]);
      } else {
        post({ url: src, vol: el.volume });
      }
    } catch (err) { /* ignore */ }
  }, true);
})();`;

webFrame.executeJavaScript(inject).catch(() => {});

window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || !e.data.__nova_audio) return;
  ipcRenderer.send('ov:audio', e.data.__nova_audio);
});
