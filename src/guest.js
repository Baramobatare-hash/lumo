'use strict';
/* Игра с другом. Друг открывает ссылку в браузере, видит картинку с карты захвата и слышит звук,
   а его нажатия (если хозяин разрешил) уходят в PS5 через LumoLink.
   Соединение прямое (WebRTC, шифруется), своего сервера нет: приглашение — в ссылке, ответ друг присылает кодом.
   Если напрямую нельзя, видео идёт через посредника Cloudflare (relay.js), когда хозяин его включил. */
(() => {
  const PAGE = 'https://baramobatare-hash.github.io/lumo/play/';
  const ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const TURN = ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp'];
  const GATHER_MS = 6000;
  const SILENCE_MS = 400;          // друг пропал с нажатой кнопкой — отпускаем её
  const DENY = (1 << 8) | (1 << 10); // Create и кнопка PS: меню консоли другу недоступно
  const NEUTRAL = '0 0 0 0 0 0 0';
  const INPUT = /^(-?\d{1,4}) (-?\d{1,4}) (-?\d{1,4}) (-?\d{1,4}) (\d{1,3}) (\d{1,3}) (\d{1,5})$/;

  /** Проверяем нажатия друга: только числа геймпада в допустимых пределах и без запрещённых кнопок */
  function clean(s) {
    const m = typeof s === 'string' && s.length < 48 && INPUT.exec(s);
    if (!m) return null;
    const v = m.slice(1).map(Number);
    for (let i = 0; i < 4; i++) v[i] = Math.max(-1000, Math.min(1000, v[i]));
    v[4] = Math.min(255, v[4]); v[5] = Math.min(255, v[5]);
    v[6] = v[6] & 0xffff & ~DENY;
    return v.join(' ');
  }
  /** Убираем из описания соединения лишнее, чтобы ссылка была короче */
  function slim(sdp) {
    return sdp.split('\r\n').filter((l) => !(l.startsWith('a=extmap:') && !/transport-wide-cc|sdes:mid/.test(l)) && !l.startsWith('a=extmap-allow-mixed')
      && !(l.startsWith('a=candidate:') && / tcp /i.test(l)) && !/^a=rtcp-fb:\d+ (goog-remb|ccm fir)/.test(l)).join('\r\n');
  }
  /** Без подсказки браузер начинает с мутной картинки и долго набирает скорость */
  function boost(sdp) {
    const id = (/^m=video \d+ \S+ (\d+)/m.exec(sdp) || [])[1];
    if (!id) return sdp;
    const add = 'x-google-start-bitrate=6000;x-google-min-bitrate=800;x-google-max-bitrate=12000';
    const re = new RegExp(`^(a=fmtp:${id} [^\\r\\n]*)`, 'm');
    return re.test(sdp) ? sdp.replace(re, `$1;${add}`) : sdp.replace(new RegExp(`^(a=rtpmap:${id} [^\\r\\n]*)`, 'm'), `$1\r\na=fmtp:${id} ${add}`);
  }
  async function pipe(data, stream) {
    return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer());
  }
  async function pack(type, sdp) {
    const z = await pipe(new TextEncoder().encode(slim(sdp)), new CompressionStream('deflate-raw'));
    let b = ''; for (const x of z) b += String.fromCharCode(x);
    return `${type}1.${btoa(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  }
  async function unpack(type, text) {
    const m = new RegExp(`${type}1\\.([A-Za-z0-9_-]{100,20000})`).exec(String(text || '').replace(/\s+/g, ''));
    if (!m) return null;
    try {
      const b = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
      const s = new TextDecoder().decode(await pipe(Uint8Array.from(b, (c) => c.charCodeAt(0)), new DecompressionStream('deflate-raw')));
      return s.startsWith('v=0') && s.length < 60000 ? s : null;
    } catch { return null; }
  }
  const gathered = (pc) => new Promise((res) => {
    if (pc.iceGatheringState === 'complete') { res(); return; }
    const t = setTimeout(res, GATHER_MS);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });

  window.LumoGuestCore = { clean, slim, pack, unpack };
  const core = window.NovaCore;
  if (!core || !window.api) return;

  const { st, S, native, app, toast } = core;
  const $ = (q) => document.querySelector(q);
  const link = window.api.link;
  // phase: off → prep → wait (ждём код) → join → live
  const G = { phase: 'off', pc: null, ctl: null, inp: null, control: false, wanted: false, lastIn: 0, neutral: true, ps5: 'off', own: null, timer: 0, tick: 0, seq: 0, video: null, vsend: null, asend: null, url: '', lost: 0, why: '', relay: false };

  const STEP = { off: 'Подключаюсь к PS5…', connecting: 'Подключаюсь к PS5…', wake: 'Бужу PS5…', retry: 'Не получается подключиться к PS5, пробую ещё раз.' };
  const tell = (m) => { if (G.ctl && G.ctl.readyState === 'open') { try { G.ctl.send(JSON.stringify(m)); } catch { /* закрывается */ } } };

  function ui(text) {
    const p = G.phase;
    $('#btnGuestNew').style.display = p === 'off' ? '' : 'none';
    $('#guestInvite').style.display = p === 'wait' || p === 'join' ? '' : 'none';
    $('#guestLive').style.display = p === 'live' ? '' : 'none';
    $('#btnGuestStop').style.display = p === 'off' ? 'none' : '';
    $('#btnGuestStop').textContent = p === 'live' ? 'Отключить друга' : 'Отменить приглашение';
    $('#btnGuestCtl').textContent = G.control ? 'Забрать управление' : G.wanted ? 'Отменить' : 'Дать управление';
    $('#guestCtl').textContent = p !== 'live' ? '' : G.control ? 'Сейчас играет друг. F8 — забрать управление.' : G.wanted ? `${STEP[G.ps5] || 'Подключаюсь к PS5…'}${G.ps5 === 'retry' && G.why ? ` Причина: ${G.why}.` : ''} Друг сможет играть, когда PS5 подключится.` : G.why ? `Управление не включилось: ${G.why}` : 'Друг пока только смотрит.';
    $('#btnGuestCtl').classList.toggle('accent', !G.wanted);
    $('#btnGuestJoin').disabled = p === 'join';
    $('#guestUrl').value = G.url;
    const def = { off: '', prep: 'Готовлю приглашение…', wait: 'Жду код от друга. Не закрывай Lumo: приглашение действует, пока программа открыта.', join: 'Соединяюсь…', live: '' };
    if (text !== undefined) $('#guestState').textContent = text; else if (def[p]) $('#guestState').textContent = def[p];
    app.classList.toggle('guest-live', p === 'live');
    $('#guestBadge').textContent = G.control ? 'Играет друг · F8 — забрать управление' : G.wanted ? 'Подключаюсь к PS5 для друга…' : 'Друг смотрит';
  }

  /* ---------- Картинка и звук ---------- */
  const videoTrack = () => (st.videoStream ? st.videoStream.getVideoTracks().find((t) => t.readyState === 'live') || null : null);

  async function gameAudio() {
    if (st.audioStream) return st.audioStream.getAudioTracks()[0] || null;
    const devs = st.devices.audio; let dev = null;
    if (native.running && native.info) {
      const name = native.info.captureName;
      dev = devs.find((d) => d.label === name) || devs.find((d) => d.label && (d.label.includes(name) || name.includes(d.label)));
    }
    if (!dev) dev = devs.find((d) => d.deviceId === S.audioId);
    if (!dev) return null;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: false, audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } } });
      G.own = s;
      return s.getAudioTracks()[0];
    } catch { return null; }
  }
  function dropAudio() { if (G.own) { G.own.getTracks().forEach((t) => t.stop()); G.own = null; } }

  async function tune() {
    const s = G.vsend;
    if (!s) return;
    const t = videoTrack(); const h = (t && t.getSettings().height) || 1080;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) return;
    Object.assign(p.encodings[0], { maxBitrate: 12e6, scaleResolutionDownBy: Math.max(1, h / 1080), networkPriority: 'high', priority: 'high' });
    p.degradationPreference = 'maintain-framerate';
    try { await s.setParameters(p); } catch (e) { console.warn('[guest]', e); }
  }
  /** Карту перезапустили или сменили — подставляем новую картинку и звук, друг ничего не заметит */
  async function refreshTracks(audioToo) {
    if (!G.pc) return;
    const seq = G.seq;
    const v = videoTrack();
    if (v !== G.video) { G.video = v; try { await G.vsend.replaceTrack(v); await tune(); } catch (e) { console.warn('[guest]', e); } }
    if (audioToo) {
      dropAudio();
      const a = await gameAudio();
      if (seq !== G.seq) { dropAudio(); return; }
      try { await G.asend.replaceTrack(a); } catch (e) { console.warn('[guest]', e); }
      if (!a) toast('Друг не услышит звук игры: аудиовход карты занят', 'warn');
    }
  }
  window.addEventListener('nova:audio', () => refreshTracks(true));

  /* ---------- Соединение ---------- */
  async function invite() {
    if (G.phase !== 'off') return;
    if (!videoTrack()) { toast('Сначала включи картинку с PS5', 'warn'); return; }
    const seq = ++G.seq;
    G.phase = 'prep'; G.url = ''; ui();
    try {
      const r = await window.api.relay.pass();
      if (seq !== G.seq) return;
      G.relay = !!r.ok;
      if (!r.ok && !r.none) toast(`Посредник не включился: ${r.error}. Пробую напрямую`, 'warn');
      const pc = new RTCPeerConnection({ iceServers: r.ok ? [...ICE, { urls: TURN, username: r.user, credential: r.pass }] : ICE, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
      G.pc = pc;
      G.inp = pc.createDataChannel('i', { ordered: false, maxRetransmits: 0 });
      G.ctl = pc.createDataChannel('c');
      G.inp.onmessage = (e) => onInput(e.data);
      G.ctl.onmessage = (e) => onCtl(e.data);
      G.ctl.onopen = () => live(seq);
      G.ctl.onclose = () => { if (seq === G.seq && G.phase === 'live') stop('Друг отключился', 'info'); };
      G.video = videoTrack();
      const vt = pc.addTransceiver(G.video, { direction: 'sendonly', sendEncodings: [{ maxBitrate: 12e6 }] });
      G.vsend = vt.sender;
      const caps = RTCRtpSender.getCapabilities('video').codecs;
      const h264 = caps.filter((c) => c.mimeType === 'video/H264' && /packetization-mode=1/.test(c.sdpFmtpLine || ''));
      const pick = [...h264.filter((c) => /profile-level-id=42e0/i.test(c.sdpFmtpLine)).slice(0, 1), ...caps.filter((c) => c.mimeType === 'video/VP8').slice(0, 1), ...caps.filter((c) => c.mimeType === 'video/rtx').slice(0, 1)];
      if (pick.length > 1) vt.setCodecPreferences(pick);
      const at = pc.addTransceiver('audio', { direction: 'sendonly' });
      G.asend = at.sender;
      const opus = RTCRtpSender.getCapabilities('audio').codecs.filter((c) => c.mimeType === 'audio/opus');
      if (opus.length) at.setCodecPreferences(opus);
      pc.onconnectionstatechange = () => onState(seq);
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (seq !== G.seq) return;
      const code = await pack('L', pc.localDescription.sdp);
      if (seq !== G.seq) return;
      G.url = `${PAGE}#${code}${r.ok ? `.${btoa(JSON.stringify([r.user, r.pass])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}` : ''}`;
      G.phase = 'wait'; ui();
      refreshTracks(true);
      G.tick = setInterval(() => refreshTracks(false), 1000);
      await copy();
    } catch (e) {
      console.error('[guest]', e);
      if (seq === G.seq) stop('Не получилось подготовить приглашение', 'err');
    }
  }
  async function copy() {
    const t = $('#guestUrl');
    let ok = false;
    try { await navigator.clipboard.writeText(G.url); ok = true; } catch { t.focus(); t.select(); try { ok = document.execCommand('copy'); } catch { /* скопирует сам */ } }
    toast(ok ? 'Ссылка скопирована, отправь её другу' : 'Выдели ссылку и скопируй её', ok ? 'ok' : 'info');
  }

  async function join() {
    if (G.phase !== 'wait') return;
    const text = $('#guestCode').value;
    if (/play\/#L1\./.test(text)) { ui('Это твоя ссылка. Нужен код, который пришлёт друг: он начинается с A1.'); return; }
    const sdp = await unpack('A', text);
    if (!sdp) { ui('Код не подходит. Попроси друга нажать «Скопировать код» и вставь его целиком.'); return; }
    const seq = G.seq;
    G.phase = 'join'; ui();
    try { await G.pc.setRemoteDescription({ type: 'answer', sdp: boost(sdp) }); } catch (e) {
      console.warn('[guest]', e);
      G.phase = 'wait'; ui('Этот код от другого приглашения. Пусть друг откроет последнюю ссылку.');
      return;
    }
    $('#guestCode').value = '';
    clearTimeout(G.timer);
    G.timer = setTimeout(() => { if (seq === G.seq && G.phase === 'join') fail(); }, 30000);
  }
  function fail() {
    stop();
    ui(G.relay ? 'Соединиться не вышло даже через посредника. Выключите VPN у себя и у друга и создай новое приглашение.' : 'Напрямую соединиться не вышло: провайдеры часто это не дают. Включи посредника ниже и создай новое приглашение.');
    if (!G.relay) $('#relayBox').open = true;
    toast('Не удалось соединиться с другом', 'err');
  }
  function onState(seq) {
    if (seq !== G.seq || !G.pc) return;
    const s = G.pc.connectionState;
    if (s === 'connected') { clearTimeout(G.lost); G.lost = 0; tune(); }
    if (G.phase === 'live' && s === 'disconnected') { release(); ui('Связь с другом прерывается…'); }
    if (G.phase === 'live' && s === 'failed') stop('Связь с другом потеряна. Создай новое приглашение', 'warn');
    if (G.phase === 'join' && s === 'failed') fail();
    if (G.phase === 'live' && s === 'connected') ui('');
  }
  function live(seq) {
    if (seq !== G.seq) return;
    clearTimeout(G.timer);
    G.phase = 'live'; G.wanted = false; G.control = false; G.url = ''; G.why = '';
    ui('');
    sync();
    toast('Друг подключился и видит игру', 'ok');
    clearInterval(G.stats); G.stats = setInterval(stats, 1000);
  }
  async function stats() {
    const pc = G.pc;
    if (!pc || G.phase !== 'live') return;
    let rtt = null; let out = null; let pair = null; const cand = new Map();
    (await pc.getStats()).forEach((r) => {
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cand.set(r.id, r.candidateType);
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000;
      if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
    });
    if (G.phase !== 'live' || !out || pc.connectionState !== 'connected') return;
    const now = performance.now(); const p = G.prev; G.prev = { b: out.bytesSent, t: now };
    const via = pair && (cand.get(pair.localCandidateId) === 'relay' || cand.get(pair.remoteCandidateId) === 'relay') ? 'через посредника' : 'напрямую';
    const mbit = p ? ((out.bytesSent - p.b) * 8) / (now - p.t) / 1000 : 0;
    $('#guestState').textContent = `${out.frameHeight || '—'}p, ${Math.round(out.framesPerSecond || 0)} fps · ${mbit.toFixed(1)} Мбит/с · до друга и обратно ${rtt === null ? '—' : Math.round(rtt)} мс · ${via}`;
  }

  /* ---------- Управление ---------- */
  function sync() { tell({ t: 'state', control: G.control, ps5: G.ps5, wanted: G.wanted, failed: !G.wanted && !!G.why, feel: (window.LumoKbm && window.LumoKbm.o.feel) || null }); }
  function release() { if (!G.neutral) { G.neutral = true; link.input(NEUTRAL); } }
  function onInput(s) {
    if (!G.control) return;
    const v = clean(s);
    if (v === null) return;
    G.lastIn = performance.now(); G.neutral = v === NEUTRAL;
    link.input(v);
  }
  function onCtl(s) {
    if (typeof s !== 'string' || s.length > 200) return;
    let m; try { m = JSON.parse(s); } catch { return; }
    if (m && m.t === 'bye') stop('Друг отключился', 'info');
    if (m && m.t === 'hi') sync();
  }
  setInterval(() => { if (G.control && performance.now() - G.lastIn > SILENCE_MS) release(); }, 100);

  function settle() {
    const on = G.phase === 'live' && G.wanted && G.ps5 === 'on';
    if (on === G.control) { ui(); sync(); return; }
    if (!on) release();
    G.control = on; G.lastIn = performance.now();
    ui(); sync();
  }
  async function give() {
    if (G.phase !== 'live' || G.wanted) return;
    G.wanted = true; G.why = ''; ui(); sync();
    if (!(await window.LumoKbmHost.connect())) { G.wanted = false; G.why = 'сначала привяжи PS5 в разделе «Управление»'; settle(); return; }
    if (!G.wanted) return;
    toast(G.ps5 === 'on' ? 'Управление у друга. F8 — забрать' : 'Подключаюсь к PS5…', 'info');
    settle();
  }
  function take(quiet) {
    if (!G.wanted) return false;
    G.wanted = false; if (!quiet) G.why = ''; settle();
    if (!quiet) toast('Управление снова у тебя', 'ok');
    return true;
  }
  link.onMsg((m) => {
    const was = G.ps5; G.ps5 = m.state;
    if (G.phase !== 'live') return;
    if (G.wanted) {
      G.why = m.state === 'retry' || m.state === 'error' ? String(m.text || 'нет связи с PS5').slice(0, 200) : m.state === 'pin' ? 'PS5 просит пароль входа, введи его в разделе «Управление» и дай управление ещё раз' : m.state === 'unpaired' ? 'сначала привяжи PS5 в разделе «Управление»' : '';
      if (m.state === 'on' && was !== 'on') toast('PS5 подключена, управление у друга. F8 — забрать', 'ok');
      if (m.state === 'pin') { toast('PS5 просит пароль входа: введи его в настройках Lumo', 'warn'); take(true); }
      if (m.state === 'error' || m.state === 'unpaired') { toast(`Нет связи с PS5: ${m.text || ''}`, 'err'); take(true); }
    }
    settle();
  });

  function stop(text, kind) {
    G.seq++;
    tell({ t: 'bye' });
    if (G.wanted) { G.wanted = false; G.control = false; release(); }
    clearTimeout(G.timer); clearInterval(G.tick); clearInterval(G.stats); G.prev = null;
    const pc = G.pc;
    G.pc = G.ctl = G.inp = G.video = G.vsend = G.asend = null; G.url = '';
    if (pc) setTimeout(() => pc.close(), 150); // «пока» должно успеть уйти
    dropAudio();
    G.phase = 'off'; ui(text || '');
    if (text) toast(text, kind || 'info');
  }

  window.LumoGuest = { get control() { return G.control; }, get busy() { return G.wanted; }, take };
  /* ---------- Посредник ---------- */
  async function relayUi(text) {
    const i = await window.api.relay.info().catch(() => null);
    const on = !!(i && i.on);
    $('#relayTitle').textContent = on ? 'Посредник включён ✓' : 'Не соединяется? Включи посредника';
    $('#relayForm').style.display = on ? 'none' : '';
    $('#btnRelayOff').style.display = on ? '' : 'none';
    $('#relayState').textContent = text || (on ? 'Если напрямую нельзя, видео пойдёт через Cloudflare.' : '');
  }
  $('#btnRelaySave').addEventListener('click', async () => {
    const b = $('#btnRelaySave'); b.disabled = true; $('#relayState').textContent = 'Проверяю ключ…';
    const r = await window.api.relay.save({ id: $('#relayId').value, token: $('#relayToken').value }).catch(() => null);
    b.disabled = false;
    if (r && r.ok) { $('#relayId').value = $('#relayToken').value = ''; relayUi('Ключ подошёл. Теперь создай новое приглашение.'); toast('Посредник включён', 'ok'); } else relayUi((r && r.error) || 'Не получилось сохранить ключ');
  });
  $('#btnRelayOff').addEventListener('click', async () => { await window.api.relay.clear(); relayUi('Ключ удалён с этого компьютера.'); });
  relayUi();
  $('#btnGuestNew').addEventListener('click', invite);
  $('#btnGuestCopy').addEventListener('click', copy);
  $('#btnGuestJoin').addEventListener('click', join);
  $('#guestCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); join(); } });
  $('#btnGuestCtl').addEventListener('click', () => { if (G.wanted) take(); else give(); });
  $('#btnGuestStop').addEventListener('click', () => stop(G.phase === 'live' ? 'Друг отключён' : ''));
  window.addEventListener('beforeunload', () => { release(); tell({ t: 'bye' }); });
  link.info().then((i) => { if (i && i.state) G.ps5 = i.state; }).catch(() => {});
  ui('');
})();
