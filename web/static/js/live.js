/* Live microphone: AudioWorklet capture -> 16 kHz Int16 over /ws/live; quick text, then a careful second pass.
   Protocol (server -> page): ready, state, partial, queued, final, checking, refined, queue, sync, error. */
(() => {
  'use strict';
  const { $, esc, fmt, icon } = App;

  // ───────────────────────────── capture worklet (browser rate -> 16 kHz mono Int16, 128 ms per message)
  function workletMain() {
    class Down16 extends AudioWorkletProcessor {
      constructor() { super(); this.step = sampleRate / 16000; this.H = Math.ceil(this.step / 2) + 1; this.pos = 0;
        this.carry = new Float32Array(0); this.out = new Int16Array(2048); this.n = 0; this.sum = 0; this.cnt = 0; }
      process(inputs) {
        const ch = inputs[0][0]; if (!ch) return true;
        const x = new Float32Array(this.carry.length + ch.length); x.set(this.carry); x.set(ch, this.carry.length);
        let p = this.pos;
        while (p + this.H < x.length) {
          let v;
          if (this.step > 1.01) {  // mean over one output period: a crude low-pass, so 8-24 kHz does not alias into speech
            const a = Math.max(0, Math.floor(p - this.step / 2)), b = Math.floor(p + this.step / 2); let s = 0;
            for (let k = a; k <= b; k++) s += x[k];
            v = s / (b - a + 1);
          } else { const i = Math.floor(p), f = p - i; v = x[i] * (1 - f) + x[i + 1] * f; }
          this.out[this.n++] = Math.max(-1, Math.min(1, v)) * 32767; this.sum += v * v; this.cnt++; p += this.step;
          if (this.n === this.out.length) {
            this.port.postMessage({pcm: this.out.buffer, rms: Math.sqrt(this.sum / this.cnt)}, [this.out.buffer]);
            this.out = new Int16Array(2048); this.n = 0; this.sum = 0; this.cnt = 0;
          }
        }
        const keep = Math.max(0, Math.floor(p) - this.H); this.carry = x.slice(keep); this.pos = p - keep; return true;
      }
    }
    registerProcessor('down16', Down16);
  }
  const workletURL = URL.createObjectURL(new Blob([`(${workletMain.toString()})()`], {type: 'application/javascript'}));

  // ───────────────────────────── settings in this panel: the pause that ends a sentence
  const PAUSES = ['0.5', '0.8', '1.2', '2'];
  const pauseSeg = App.segmented($('#pauseSeg'), {
    value: PAUSES.includes(App.store.get('asr-pause')) ? App.store.get('asr-pause') : '0.8',
    onChange: (v) => App.store.set('asr-pause', v),
  });

  // ───────────────────────────── level meter: recent loudness as a scrolling row of bars
  const wave = $('#liveWave');
  let levels = [], bars = [], BARS = 0;
  function buildBars() {  // one 4px bar every ~9px, whatever the width
    const n = Math.max(24, Math.min(110, Math.floor((wave.clientWidth - 28) / 9)));
    if (n === BARS) return;
    bars.forEach((b) => b.remove());
    levels = Array.from({length: n}, (_, i) => levels[levels.length - n + i] || 0);
    bars = [];
    for (let i = 0; i < n; i++) {
      const b = document.createElement('i');
      b.style.setProperty('--i', String(i % 14));
      wave.appendChild(b); bars.push(b);
    }
    BARS = n;
    drawWave();
  }
  let drawQueued = false;
  function drawWave() {
    drawQueued = false;
    for (let i = 0; i < BARS; i++) {
      // a slight taper at both ends, so the row reads as a waveform rather than a bar chart
      const edge = Math.min(1, (Math.min(i, BARS - 1 - i) + 2) / 8);
      bars[i].style.transform = levels[i] ? `scaleY(${(0.05 + 0.95 * levels[i] * edge).toFixed(3)})` : '';
    }
  }
  function pushLevel(rms) {
    const db = 20 * Math.log10(rms + 1e-6);
    const v = Math.max(0, Math.min(1, (db + 60) / 50));
    levels.shift(); levels.push(Math.max(0.001, Math.pow(v, 1.6)));
    if (!drawQueued) { drawQueued = true; requestAnimationFrame(drawWave); }
  }
  buildBars();
  if (window.ResizeObserver) new ResizeObserver(() => buildBars()).observe(wave);
  function resetWave() { levels.fill(0); drawWave(); }

  // ───────────────────────────── state
  const live = {s: null, on: false, starting: false, sess: 0, q: {waiting: 0, checking: 0}};
  const CHIP = {queued: ['queued', 'is-neutral'], quick: ['quick', 'is-warning'], checking: ['listening again…', 'checking'],
    checked: ['✓ checked', 'is-success'], edited: ['✎ edited', 'is-info']};
  const STATES = {
    off: ['', 'Not listening'], load: ['is-busy', 'Loading the model…'], listen: ['is-listen', 'Paused · listening for your voice'],
    speak: ['is-speak', 'Recording'], finish: ['is-busy', 'Finishing the last sentences…'],
  };
  function setLiveState(k) {
    const [cls, text] = STATES[k];
    const pill = $('#liveState');
    pill.className = 'state-pill ' + cls;
    const busy = cls === 'is-busy';
    let sp = pill.querySelector('.spinner-sm');
    if (busy && !sp) pill.insertAdjacentHTML('afterbegin', '<span class="spinner-sm" aria-hidden="true"></span>');
    if (!busy && sp) sp.remove();
    $('#liveText').textContent = text;
    $('#liveHero').dataset.state = k;
    if (k === 'off' || k === 'finish') resetWave();
  }
  function setButton(mode) {  // start | starting | stop
    const b = $('#liveBtn');
    b.disabled = mode === 'starting';
    b.classList.toggle('btn-primary', mode !== 'stop');
    b.classList.toggle('btn-danger', mode === 'stop');
    b.innerHTML = mode === 'stop' ? `${icon('stop', 18)}<span>Stop</span>`
      : mode === 'starting' ? '<span class="spinner-sm" aria-hidden="true"></span><span>Starting…</span>'
      : `${icon('mic', 20)}<span>Start listening</span>`;
  }
  function setOn(on) {
    $('#liveRoot').dataset.live = on ? 'on' : 'off';
    pauseSeg.disable(on);
    const dot = $('#navLiveDot'); if (dot) dot.hidden = !on;
  }
  function showErr(msg) {
    const el = $('#liveErr');
    el.hidden = !msg;
    el.innerHTML = msg ? `${icon('alert', 16)}<span></span>` : '';
    if (msg) { el.querySelector('span').textContent = msg; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; }
  }

  const out = $('#liveOut');
  const rowId = (s, key) => `l${s.id}-${key}`;
  function stick(fn) {  // follow new lines only if the user has not scrolled up to read
    const atEnd = out.scrollHeight - out.scrollTop - out.clientHeight < 60;
    fn(); if (atEnd) out.scrollTop = out.scrollHeight;
  }
  function liveRow(s, key, start) {
    let el = document.getElementById(rowId(s, key));
    if (el) return el;
    el = document.createElement('div'); el.id = rowId(s, key); el.className = 'line';
    Object.assign(el.dataset, {key, sess: s.name, start});
    el.innerHTML = `<time>${fmt(start)}</time><div class="body"><div class="t" lang="km"></div><div class="alts"></div></div>
      <div class="side"><span class="badge"></span><span class="tag"></span>
        <button type="button" class="icon-btn is-quiet is-sm play" aria-label="Play what was recorded">${icon('play', 14)}</button>
        <button type="button" class="icon-btn is-quiet is-sm again" aria-label="Listen again">${icon('refresh', 14)}</button></div>`;
    out.insertBefore(el, document.getElementById('lp' + s.id));  // above the grey draft line
    wireRow(el); return el;
  }
  function setRow(el, {text, lang, status}) {
    if (text !== undefined) el.querySelector('.t').textContent = text;
    if (lang) el.querySelector('.tag').textContent = lang.toUpperCase();
    if (status) {
      el.dataset.status = status; el.classList.toggle('queued', status === 'queued');
      const c = el.querySelector('.badge'), [label, cls] = CHIP[status];
      c.className = 'badge ' + cls; c.textContent = label;
      el.querySelector('.t').title = status === 'queued' ? '' : 'Click to correct';
    }
  }
  function draftRow(s, m) {  // grey italic text of the sentence still being spoken
    let el = document.getElementById('lp' + s.id);
    if (!m || !m.text) { el?.remove(); return; }
    if (!el) {
      el = document.createElement('div'); el.id = 'lp' + s.id; el.className = 'line partial';
      el.innerHTML = '<time></time><div class="body"><div class="t" lang="km"></div></div><div class="side"><span class="tag"></span></div>';
      out.appendChild(el);
    }
    el.querySelector('time').textContent = fmt(m.start); el.querySelector('.t').textContent = m.text;
    el.querySelector('.tag').textContent = (m.lang || '').toUpperCase();
  }
  function updateInfo() {
    const n = out.querySelectorAll('.line:not(.partial)').length, s = live.s;
    const parts = [`${n} sentence${n === 1 ? '' : 's'}`];
    if (live.on && s?.t0) parts.unshift(`Listening for ${fmt((Date.now() - s.t0) / 1000)}`);
    $('#liveInfo').textContent = parts.join(' · ');
    const {waiting, checking} = live.q;
    $('#liveQueue').innerHTML = waiting || checking
      ? `<span class="badge is-warning">Waiting for quick text <b>${waiting}</b></span><span class="badge is-info">Waiting to be listened to again <b>${checking}</b></span>` : '';
  }
  async function postForm(url, fields) {
    const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const r = await fetch(url, {method: 'POST', body: fd}), j = await r.json().catch(() => ({detail: r.statusText}));
    if (!r.ok) throw new Error(j.detail || r.statusText); return j;
  }
  async function saveEdit(el, text) {
    const t = el.querySelector('.t');
    try {
      await postForm('/api/live/edit', {session: el.dataset.sess, key: el.dataset.key, text});
      setRow(el, {text, status: 'edited'});
      App.toast('Correction saved.', 'success');
    } catch (e) { App.toast('Could not save the correction: ' + e.message, 'error'); t.textContent = t.dataset.orig; }
  }
  let player = null;
  function setPlayIcon(btn, playing) {
    btn.innerHTML = icon(playing ? 'stop' : 'play', 14);
    btn.setAttribute('aria-label', playing ? 'Stop playing' : 'Play what was recorded');
    btn.setAttribute('aria-pressed', String(playing));
  }
  function playRow(el) {
    const btn = el.querySelector('.play');
    if (player) { const same = player.el === el; player.a.pause(); setPlayIcon(player.btn, false); player = null; if (same) return; }
    const a = new Audio(`/api/live/clip?session=${encodeURIComponent(el.dataset.sess)}&key=${encodeURIComponent(el.dataset.key)}`);
    player = {a, el, btn}; setPlayIcon(btn, true);
    a.onended = a.onerror = () => { setPlayIcon(btn, false); if (player?.a === a) player = null; };
    a.play().catch(a.onerror);
  }
  // Listen again: every model selected in the top bar (at most 4), one after another. Rows for all of them appear at
  // once; each fills in when its model answers. Live mode itself only ever runs the first (primary) model.
  const relistenModels = () => App.cfg().models.slice(0, App.MAX_MODELS || 4);
  async function relisten(el) {
    const box = el.querySelector('.alts'), btn = el.querySelector('.again');
    btn.disabled = true; box.innerHTML = '';
    const lang = App.cfg().language;
    const jobs = relistenModels().map((key) => {
      const name = App.modelShort(key);
      const alt = document.createElement('div'); alt.className = 'alt'; box.appendChild(alt);
      alt.innerHTML = `<div class="who">${icon(App.modelIcon?.(key) || 'wave', 13)}<b>${esc(name)}</b><span class="muted">waiting</span></div>`;
      return {key, name, alt};
    });
    for (const {key, name, alt} of jobs) {
      alt.querySelector('.who').innerHTML = `<span class="spinner-sm" aria-hidden="true"></span><b>${esc(name)}</b><span>listening<span class="dot-animation"></span></span>`;
      try {
        const j = await postForm('/api/live/relisten', {session: el.dataset.sess, key: el.dataset.key, model: key, language: lang});
        alt.innerHTML = `<div class="who"><b>${esc(name)}</b><span>${Number(j.took || 0).toFixed(1)} s</span>
          <button type="button" class="btn btn-secondary btn-sm">${icon('check', 14)}Use this</button></div>
          <div class="km">${esc(j.text) || '<i>(no speech found)</i>'}</div>`;
        const use = alt.querySelector('button'); use.disabled = !j.text;
        use.onclick = async () => { const t = el.querySelector('.t'); t.dataset.orig = t.textContent; await saveEdit(el, j.text); box.innerHTML = ''; };
      } catch (e) { alt.className = 'alt is-error'; alt.textContent = `${name}: ${e.message}`; }
    }
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'btn btn-quiet btn-sm alts-close'; close.innerHTML = `${icon('x', 14)}Close`;
    close.onclick = () => { box.innerHTML = ''; btn.focus(); }; box.appendChild(close); btn.disabled = false;
    App.refreshInfo();  // a model may have just been loaded
  }
  // One line in the live panel while several models are selected: live uses the first, ↻ runs them all
  function renderHint() {
    const el = $('#liveHint'); if (!el) return;
    const {models} = App.cfg();
    el.hidden = models.length < 2;
    if (el.hidden) return;
    const html = `${icon('info', 15)}<span>Live uses <b>${esc(App.modelShort(models[0]))}</b>. The others: <span class="nowrap"><span class="live-hint-key" aria-hidden="true">${icon('refresh', 12)}</span><b>Listen again</b></span> on a sentence.</span>`;
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }
  window.addEventListener('app:cfg', renderHint);
  window.addEventListener('app:info', renderHint);
  function wireRow(el) {
    const t = el.querySelector('.t');
    t.tabIndex = 0;
    const edit = () => {
      if (el.dataset.status === 'queued' || t.isContentEditable) return;
      t.dataset.orig = t.textContent; t.contentEditable = 'true'; t.focus();
      const r = document.createRange(); r.selectNodeContents(t); r.collapse(false);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    };
    t.onclick = edit;
    t.onkeydown = (e) => {
      if (!t.isContentEditable) { if (e.key === 'Enter') { e.preventDefault(); edit(); } return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); t.blur(); }
      else if (e.key === 'Escape') { e.stopPropagation(); t.textContent = t.dataset.orig; t.blur(); }
    };
    t.onblur = () => {
      if (!t.isContentEditable) return;
      t.contentEditable = 'false'; const text = t.textContent.replace(/\s+/g, ' ').trim();
      if (!text || text === t.dataset.orig) t.textContent = t.dataset.orig; else saveEdit(el, text);
    };
    el.querySelector('.play').onclick = () => playRow(el);
    el.querySelector('.again').onclick = () => relisten(el);
  }
  function onLiveMessage(s, m) {
    const row = (id) => document.getElementById(rowId(s, String(id)));
    switch (m.type) {
      case 'ready':
        s.ready = true; s.name = m.session; s.t0 = Date.now(); setLiveState('listen');
        $('#liveFolder').textContent = 'Saved in ' + m.folder;
        s.timer = setInterval(updateInfo, 1000); updateInfo(); App.refreshInfo(); break;
      case 'state': if (!s.stopped) setLiveState(m.state === 'speaking' ? 'speak' : 'listen'); break;
      case 'partial': if (!s.stopped && !row(m.id)) stick(() => draftRow(s, m)); break;
      case 'queued': stick(() => { draftRow(s, null); setRow(liveRow(s, String(m.id), m.start), {text: 'listening back…', status: 'queued'}); }); updateInfo(); break;
      case 'final': {
        const el = row(m.key); if (!el) break;
        if (m.text) { setRow(el, {text: m.text, lang: m.lang, status: 'quick'}); $('#liveSr').textContent = m.text; } else el.remove();
        updateInfo(); break;
      }
      case 'checking': for (const id of m.ids) { const el = row(id); if (el?.dataset.status === 'quick') setRow(el, {status: 'checking'}); } break;
      case 'refined': {
        const els = m.ids.map(row).filter(Boolean);
        if (m.skipped) { els.forEach((el) => el.dataset.status === 'checking' && setRow(el, {status: 'quick'})); break; }
        if (!els.length) break;
        if (!m.text) { els.forEach((el) => el.remove()); updateInfo(); break; }
        const el = els[0], before = els.map((e) => e.querySelector('.t').textContent).join(' ');
        els.slice(1).forEach((e) => e.remove());
        el.id = rowId(s, m.key); el.dataset.key = m.key;
        setRow(el, {text: m.text, lang: m.lang, status: 'checked'});
        if (before !== m.text) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
        updateInfo(); break;
      }
      case 'queue': if (live.s === s) { live.q = m; updateInfo(); } break;
      case 'recorded': s.recorded = true; break;
      case 'sync': s.ws.close(); break;
      case 'error': App.toast(m.message, 'error'); break;
    }
  }
  async function makeGraph(stream) {  // ask for a 16 kHz context (no resampling needed); fall back to the default rate
    for (const opts of [{sampleRate: 16000}, {}]) {
      let ac;
      try {
        ac = new AudioContext(opts); await ac.resume(); await ac.audioWorklet.addModule(workletURL);
        const src = ac.createMediaStreamSource(stream), node = new AudioWorkletNode(ac, 'down16');
        const mute = ac.createGain(); mute.gain.value = 0; src.connect(node); node.connect(mute).connect(ac.destination);
        return {ac, node};
      } catch (e) { ac?.close(); if (!opts.sampleRate) throw e; }
    }
  }
  async function startLive() {
    if (live.on || live.starting) return;  // a double click must not open a second microphone
    live.starting = true; showErr(''); setButton('starting');
    const c = App.cfg(), pause = pauseSeg.value || '0.8'; let stream = null, graph = null, started = false;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true}});
      } catch (e) { showErr(App.micError(e)); return; }
      graph = await makeGraph(stream);
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws/live?model=${encodeURIComponent(c.model)}&language=${encodeURIComponent(c.language)}&pause=${encodeURIComponent(pause)}`);
      ws.binaryType = 'arraybuffer';
      const s = {id: ++live.sess, ws, stream, ac: graph.ac, node: graph.node, ready: false, stopped: false};
      live.s = s; live.on = true; live.q = {waiting: 0, checking: 0}; started = true;
      setLiveState('load'); setButton('stop'); setOn(true);
      ws.onmessage = (e) => onLiveMessage(s, JSON.parse(e.data));
      ws.onclose = () => {
        s.recorded = true;  // the server closes session.wav when the connection ends, Stop or not
        clearInterval(s.timer); document.getElementById('lp' + s.id)?.remove();
        if (!s.ready && !s.stopped) App.toast('The live connection closed before it was ready. Is the server still running?', 'error');
        if (!s.stopped) stopLive();
        if (live.s === s) { live.q = {waiting: 0, checking: 0}; if (!live.on) setLiveState('off'); updateInfo(); }
      };
      s.node.port.onmessage = (e) => {
        if (s.stopped) return;
        pushLevel(e.data.rms);
        if (s.ready && ws.readyState === 1) ws.send(e.data.pcm);
      };
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop()); graph?.ac.close();
      App.toast('Could not start listening: ' + e.message, 'error');
    } finally {
      live.starting = false;
      if (!started) setButton('start');
    }
  }
  function stopLive() {
    const s = live.s; if (!s || s.stopped) return;
    s.stopped = true; live.on = false;
    s.node.port.onmessage = null; s.stream.getTracks().forEach((t) => t.stop()); s.ac.close();
    if (s.ws.readyState === 1) {  // the server finishes the queue (quick + careful pass), then sends 'sync' and we close
      s.ws.send('flush'); setLiveState('finish'); setTimeout(() => s.ws.close(), 180000);
    } else { s.ws.close(); setLiveState('off'); }
    setButton('start'); setOn(false);
  }
  $('#liveBtn').onclick = () => (live.on ? stopLive() : startLive());

  const liveLines = () => [...out.querySelectorAll('.line:not(.partial):not(.queued)')]
    .map((el) => ({start: +el.dataset.start, text: el.querySelector('.t').textContent}));
  $('#liveCopy').onclick = async () => {
    const lines = liveLines();
    if (!lines.length) { App.toast('Nothing to copy yet.', 'info'); return; }
    const ok = await App.copy(lines.map((l) => l.text).join('\n'));
    App.toast(ok ? `Copied ${lines.length} sentence${lines.length === 1 ? '' : 's'}.` : 'The browser blocked the clipboard. Use Download .txt instead.', ok ? 'success' : 'warning');
  };
  $('#liveTxt').onclick = () => {
    const lines = liveLines();
    if (!lines.length) { App.toast('Nothing to download yet.', 'info'); return; }
    App.download('live-transcript.txt', lines.map((l) => `[${fmt(l.start)}] ${l.text}`).join('\n'));
  };
  $('#liveWav').onclick = () => {  // the server finishes the file the moment Stop is pressed, then says 'recorded'
    const s = live.s;
    if (!s?.name) { App.toast('Nothing recorded yet.', 'info'); return; }
    if (!s.stopped) { App.toast('The recording can be downloaded once you press Stop.', 'info'); return; }
    if (!s.recorded) { App.toast('Saving the recording… try again in a moment.', 'info'); return; }
    const a = document.createElement('a');
    a.href = `/api/live/recording?session=${encodeURIComponent(s.name)}`; a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  };
  $('#liveClear').onclick = () => {
    if (!out.children.length) return;
    out.innerHTML = ''; updateInfo();
    App.toast('Screen cleared. The recordings stay saved.', 'info');
  };
  // Leaving the page while listening: release the microphone cleanly
  addEventListener('pagehide', () => { if (live.on) stopLive(); });
  setButton('start');
  setLiveState('off');
  renderHint();
})();
