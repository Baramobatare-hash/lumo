'use strict';
// Упаковка Electron-приложения в папку dist\electron\Lumo-win32-x64 (её забирает Inno Setup)
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const helper = path.join(root, 'native', 'bin', 'LumoAudio.exe');
const flowHelper = path.join(root, 'native', 'bin', 'LumoFlow.exe');

(async () => {
  const mod = require('@electron/packager');
  const packager = mod.packager || mod.default || mod;

  const extraResource = [];
  if (fs.existsSync(helper)) extraResource.push(helper);
  else console.warn('ВНИМАНИЕ: native\\bin\\LumoAudio.exe не найден — звук будет только в браузерном режиме');
  if (fs.existsSync(flowHelper)) extraResource.push(flowHelper);
  else console.warn('ВНИМАНИЕ: native\\bin\\LumoFlow.exe не найден — ускорение NVIDIA для генерации кадров будет недоступно');

  const linkHelper = path.join(root, 'native', 'bin', 'LumoLink.exe');
  if (fs.existsSync(linkHelper)) {
    // LumoLink — отдельная программа под AGPL-3.0, её лицензия едет рядом
    fs.copyFileSync(path.join(root, 'native', 'LumoLink', 'COPYING'), path.join(root, 'native', 'bin', 'LumoLink-LICENSE.txt'));
    extraResource.push(linkHelper, path.join(root, 'native', 'bin', 'LumoLink-LICENSE.txt'));
  } else console.warn('ВНИМАНИЕ: native\\bin\\LumoLink.exe не найден — управление мышью и клавиатурой будет недоступно');

  // ffmpeg для эфира и клипов
  try {
    const ff = require('ffmpeg-static');
    if (ff && fs.existsSync(ff)) extraResource.push(ff);
    else console.warn('ВНИМАНИЕ: ffmpeg-static не скачался — эфир и клипы работать не будут');
  } catch {
    console.warn('ВНИМАНИЕ: пакет ffmpeg-static не установлен — эфир и клипы работать не будут');
  }

  const pkg = require(path.join(root, 'package.json'));
  const out = await packager({
    dir: root,
    name: 'Lumo',
    executableName: 'Lumo',
    platform: 'win32',
    arch: 'x64',
    out: path.join(root, 'dist', 'electron'),
    overwrite: true,
    asar: true,
    prune: true,
    icon: path.join(root, 'build', 'icon.ico'),
    extraResource,
    appVersion: pkg.version,
    buildVersion: pkg.version,
    appCopyright: 'Lumo',
    win32metadata: {
      CompanyName: 'Lumo',
      ProductName: 'Lumo',
      FileDescription: 'Lumo',
      InternalName: 'Lumo',
      OriginalFilename: 'Lumo.exe',
    },
    ignore: [
      /^\/(dist|native|installer|tools|preview)($|\/)/,
      /^\/node_modules\/\.cache($|\/)/,
      /\.(bat|cmd|ps1|log|iss)$/i,
      /^\/README\.md$/,
    ],
  });
  console.log('Готово:', out.join(', '));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
