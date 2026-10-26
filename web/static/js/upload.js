/* "Transcribe a file" panel (#panel-file).
 *
 * Port of telecloud's upload flow to plain JS: one dropzone for every stage (idle, drag over, recording, working,
 * success, error), a queue that starts by itself and runs one file at a time, and per file a glass card with an
 * animated stage stepper (Upload -> Convert -> Find speech -> Transcribe -> Done), the overall progress, the live
 * transcript next to a player, stats and exports.
 *
 * Several models (App.cfg().models, up to 4) run on each file: the card then lists every model with its own status
 * and progress, and the results switch between a side-by-side table (one row per decode window, one column per model)
 * and one tab per model. A job with one model, or from a server without `runs`, looks exactly as before.
 *
 * Talks to: POST /api/transcribe (multipart: file, model | models, language, chunk),
 * GET /api/job/{id}?since=N[&since_runs=n0,n1,...], POST /api/job/{id}/cancel, GET /api/job/{id}/audio (converted
 * 16 kHz mono WAV). Uses window.App from common.js.
 */
(function () {
  'use strict';

  // ── App helpers (common.js), with small fallbacks so a missing helper never breaks the panel ──
  const app = () => window.App || {};
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => (app().esc ? app().esc(s == null ? '' : String(s)) : String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]));
  const fmt = (sec) => {
    if (app().fmt) return app().fmt(sec);
    const t = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  };
  const fmtBytes = (n) => {
    if (app().fmtBytes) return app().fmtBytes(n);
    n = Number(n) || 0;
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
  };
  const toast = (msg, type) => { if (app().toast) app().toast(msg, type || 'info'); };
  const store = {
    get(k) { try { return app().store ? app().store.get(k) : null; } catch (e) { return null; } },
    set(k, v) { try { if (app().store) app().store.set(k, v); } catch (e) { /* never throws */ } },
  };
  const cfg = () => { try { return (app().cfg && app().cfg()) || {}; } catch (e) { return {}; } };
  const download = (name, text, mime) => {
    if (app().download) return app().download(name, text, mime);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    return undefined;
  };
  const micError = (err) => {
    if (app().micError) return app().micError(err);
    return (err && err.message) || 'The microphone could not be opened.';
  };

  // Icons: App.icon first; a local set covers names App may not have (chevron, scan, text, hourglass)
  const PATHS = {
    upload: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/>',
    file: '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5"/>',
    video: '<rect x="3" y="6" width="13" height="12" rx="2.5"/><path d="m16 10.5 5-3v9l-5-3"/>',
    audio: '<path d="M9 18V5.5l11-2V16"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    wave: '<path d="M3 12h1.5M7 8.5v7M10.5 5v14M14 9v6M17.5 6.5v11M21 12h-.5"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    alert: '<path d="M10.3 4.2 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
    copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5"/>',
    download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    sparkles: '<path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.8L12 18.5l-1.8-5.9L4.5 10.8 10.2 9z"/>',
    trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    scan: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/><path d="M8.5 11h1M11 8.5v5M13.5 10v2"/>',
    text: '<path d="M4 6h16M4 10.5h16M4 15h10M4 19.5h6"/>',
    convert: '<path d="M4 8h12.5M13 4.5 16.5 8 13 11.5"/><path d="M20 16H7.5M11 12.5 7.5 16l3.5 3.5"/>',
    cloud: '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
    columns: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18"/>',
  };
  const OWN = new Set(['chevron', 'scan', 'text', 'convert']);
  function icon(name, size) {
    size = size || 18;
    if (!OWN.has(name) && app().icon) {
      try { const s = app().icon(name, size); if (s) return s; } catch (e) { /* fall back */ }
    }
    return `<svg class="ui-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name] || PATHS.file}</svg>`;
  }
  function successCheck(size) {
    if (app().successCheck) { try { const s = app().successCheck(size); if (s) return s; } catch (e) { /* fall back */ } }
    return `<svg class="success-check" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle pathLength="1" cx="12" cy="12" r="10"/><path pathLength="1" d="M7.5 12.5l3 3 6-6.5"/></svg>`;
  }

  // ── Constants ──
  const MAX_BYTES = 3 * 1024 * 1024 * 1024;
  const POLL_MS = 700;
  const CHUNKS = [10, 15, 20];
  const CHUNK_KEY = 'upload.chunk';
  const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const STEPS = [
    { key: 'upload', label: 'Upload', icon: 'upload' },
    { key: 'queue', label: 'Queue', icon: 'clock' },
    { key: 'convert', label: 'Convert', icon: 'convert' },
    { key: 'detect', label: 'Find speech', icon: 'scan' },
    { key: 'transcribe', label: 'Transcribe', icon: 'text' },
    { key: 'done', label: 'Done', icon: 'check' },
  ];
  // Step indexes: a file waits in the Queue (the server runs 2 files at a time) before it is read and converted
  const S_UPLOAD = 0, S_QUEUE = 1, S_CONVERT = 2, S_DETECT = 3, S_TRANSCRIBE = 4;
  const STAGE_STEP = { queued: S_QUEUE, probing: S_CONVERT, converting: S_CONVERT, detecting: S_DETECT, transcribing: S_TRANSCRIBE };
  const STAGE_TEXT = {
    queued: 'Waiting for another file to finish',
    probing: 'Reading the file',
    converting: 'Converting to 16 kHz mono audio',
    detecting: 'Finding speech',
    transcribing: 'Transcribing',
  };

  // Rotating reassurance (telecloud useRotatingText): shown when a step sits long without visible progress
  const REASSURE = {
    upload: ['Saving the file on the server', 'Big files take a moment to write', 'Handing it to the converter next', 'Hang tight, nothing is stuck'],
    queued: ['Your file is next in line', 'It starts by itself, no need to stay here', 'The server works on 2 files at a time'],
    probing: ['Looking for the sound track', 'Checking the format and the length', 'Almost ready to convert'],
    converting: ['Pulling the sound out of the file', 'Resampling to 16 kHz mono', 'Long files take a little while', 'Still converting, nothing is stuck'],
    detecting: ['Listening for where people speak', 'Skipping music and silence', 'Cutting at pauses so no word is split'],
    transcribing: ['The model is working on the next chunk', 'Khmer takes a little longer per second', 'Text appears below as soon as it is ready', 'Still working, nothing is stuck'],
  };

  const HINTS = {
    no_audio: 'Pick a video or audio file that has sound.',
    unreadable: "This isn't an audio or video format. Try exporting it as MP3, M4A, WAV or MP4.",
    empty: 'The file has no audio to listen to (0 seconds). Check that the recording actually captured something.',
    too_large: 'Files can be up to 3 GB. Trim it, or export only the audio, and try again.',
    internal: 'Something went wrong on the server. Try again; if it keeps failing, check logs/web.log.',
    network: "Couldn't reach the server. Check that it is still running, then retry.",
    lost: 'The server was restarted and forgot this job. Retry to start it again.',
    upload: 'The server turned the file down. Retry, or try a different file.',
  };

  const VIDEO_EXT = new Set('mp4 m4v mov mkv webm avi wmv flv f4v mpg mpeg mpe m2v 3gp 3g2 ts mts m2ts ogv vob asf rm rmvb divx dv mxf'.split(' '));
  const AUDIO_EXT = new Set('mp3 wav wave m4a m4b aac flac ogg oga opus wma aif aiff aifc amr awb caf weba mka ac3 eac3 dts alac ape wv mpc spx gsm au snd mp2 voc ra'.split(' '));
  const IMAGE_EXT = new Set('jpg jpeg png gif webp heic heif bmp tif tiff svg avif'.split(' '));
  const CODECS = {
    h264: 'H.264', hevc: 'HEVC', h265: 'HEVC', vp8: 'VP8', vp9: 'VP9', av1: 'AV1', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2',
    mpeg1video: 'MPEG-1', prores: 'ProRes', mjpeg: 'MJPEG', theora: 'Theora', wmv3: 'WMV', msmpeg4v3: 'DivX', h263: 'H.263',
    aac: 'AAC', mp3: 'MP3', mp2: 'MP2', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', alac: 'ALAC', ac3: 'AC-3', eac3: 'E-AC-3',
    dts: 'DTS', wmav2: 'WMA', wmapro: 'WMA Pro', amr_nb: 'AMR', amr_wb: 'AMR-WB', pcm_s16le: 'PCM', pcm_s24le: 'PCM 24-bit',
    pcm_s32le: 'PCM 32-bit', pcm_f32le: 'PCM float', pcm_u8: 'PCM 8-bit', pcm_mulaw: 'µ-law', pcm_alaw: 'A-law', ape: 'APE',
  };

  const extOf = (name) => { const m = /\.([a-z0-9]{1,6})$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''; };
  const stemOf = (name) => String(name || 'transcript').replace(/\.[^.]+$/, '') || 'transcript';
  const clamp01 = (x) => Math.max(0, Math.min(1, Number(x) || 0));
  const isNum = (x) => typeof x === 'number' && isFinite(x);
  const KHMER = /[ក-៿᧠-᧿]/;

  /** Type badge before (and after) probing: label + tone, like telecloud's mimeInfo but via tokens. */
  function typeInfo(name, mime, kind) {
    const ext = extOf(name);
    mime = String(mime || '').toLowerCase();
    if (!kind) {
      if (mime.startsWith('video/')) kind = 'video';
      else if (mime.startsWith('audio/')) kind = 'audio';
      else if (VIDEO_EXT.has(ext)) kind = 'video';
      else if (AUDIO_EXT.has(ext)) kind = 'audio';
      else kind = 'other';
    }
    if (kind === 'video') return { kind, label: 'VIDEO', tone: 'accent', icon: 'video', ext };
    if (kind === 'audio') return { kind, label: 'AUDIO', tone: 'success', icon: 'audio', ext };
    if (mime.startsWith('image/') || IMAGE_EXT.has(ext)) return { kind, label: 'IMAGE', tone: 'accent', icon: 'file', ext };
    if (mime.includes('pdf') || ext === 'pdf') return { kind, label: 'PDF', tone: 'danger', icon: 'file', ext };
    if (/zip|rar|tar|7z|gzip/.test(mime) || ['zip', 'rar', 'tar', '7z', 'gz'].includes(ext)) return { kind, label: 'ZIP', tone: 'warning', icon: 'file', ext };
    if (/word|document|text|json/.test(mime) || ['doc', 'docx', 'txt', 'rtf', 'md', 'srt', 'vtt'].includes(ext)) return { kind, label: 'DOC', tone: 'muted', icon: 'file', ext };
    return { kind, label: 'FILE', tone: 'muted', icon: 'file', ext };
  }

  function mediaChips(m, item) {
    const out = [];
    if (!m) return out;
    out.push(m.kind === 'video' ? 'Video' : 'Audio');
    const ext = extOf(item.name);
    let cont = String(m.container || '');
    if (cont.includes(',')) { const parts = cont.split(','); cont = parts.includes(ext) ? ext : parts[0]; }
    if (cont === 'matroska') cont = ext === 'webm' ? 'webm' : 'mkv';
    if (cont) out.push(cont.toUpperCase());
    if (m.width && m.height) out.push(`${m.width}×${m.height}`);
    if (isNum(m.duration) && m.duration > 0) out.push(fmt(m.duration));
    const codecs = [m.video_codec, m.audio_codec].filter(Boolean).map((c) => CODECS[c] || String(c).toUpperCase()).join(' / ');
    if (codecs) out.push(codecs);
    const sr = isNum(m.sample_rate) && m.sample_rate > 0 ? `${+(m.sample_rate / 1000).toFixed(1)} kHz` : '';
    const ch = m.channels === 1 ? 'mono' : m.channels === 2 ? 'stereo' : m.channels === 6 ? '5.1' : m.channels === 8 ? '7.1' : m.channels ? `${m.channels} ch` : '';
    if (sr || ch) out.push([sr, ch].filter(Boolean).join(' '));
    return out;
  }

  const etaText = (s) => {
    if (!isNum(s) || s < 0) return '';
    s = Math.round(s);
    if (s < 5) return 'a few seconds left';
    if (s < 60) return `${s} s left`;
    return `${fmt(s)} left`;
  };

  function srtTime(t, sep) {
    const ms = Math.max(0, Math.round((Number(t) || 0) * 1000));
    const p = (n, w) => String(n).padStart(w || 2, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor((ms % 3600000) / 60000))}:${p(Math.floor((ms % 60000) / 1000))}${sep}${p(ms % 1000, 3)}`;
  }

  // ── Models: the top-bar selection (App.cfg().models, primary first); names and icons from App.info ──
  const MAX_MODELS = 4;
  function selectedModels() {
    const c = cfg();
    const list = Array.isArray(c.models) && c.models.length ? c.models : [c.model];
    return list.filter(Boolean).map(String).filter((k, i, a) => a.indexOf(k) === i).slice(0, MAX_MODELS);
  }
  function modelInfo(key) {
    const ms = (app().info && Array.isArray(app().info.models)) ? app().info.models : [];
    return ms.find((m) => m && m.key === key) || null;
  }
  function modelName(key) {
    if (!key) return 'Model';
    if (app().modelShort) { try { const s = app().modelShort(key); if (s) return String(s); } catch (e) { /* fall back */ } }
    const m = modelInfo(key);
    return (m && (m.short || m.label)) || String(key);
  }
  function modelIcon(key) {
    if (app().modelIcon) { try { const n = app().modelIcon(key); if (n) return n; } catch (e) { /* fall back */ } }
    const m = modelInfo(key) || {};
    const k = String(key || '');
    if (m.cloud === true || m.group === 'gemini' || k.startsWith('gemini/')) return 'cloud';
    if (k === 'original') return 'columns';
    if (m.group === 'whisper' || k.startsWith('whisper')) return 'wave';
    return 'sparkles';
  }
  const slugOf = (s) => String(s || 'model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';

  const RUN_DONE = new Set(['done', 'error', 'cancelled']);
  const runFinished = (r) => RUN_DONE.has(r.stage);
  const newRun = (key) => ({
    key, stage: 'waiting', message: '', progress: 0, eta: null, windowsDone: 0, segments: [], langs: new Set(),
    error: null, errorCode: null, elapsed: null, score: null, t0: 0, t1: 0, started: false,
  });
  const isMulti = (it) => Array.isArray(it.runs) && it.runs.length > 1;
  const hasText = (it) => (isMulti(it) ? it.runs.some((r) => r.segments.length > 0) : it.segments.length > 0);
  const shownRun = (it) => (it.runs && it.runs[it.sel]) || (it.runs && it.runs[0]) || null;
  // Texts are compared loosely (case, spacing, punctuation), so only real wording differences count as disagreement
  const normText = (s) => String(s || '').toLowerCase().replace(/[\s.,!?;:"'“”‘’()\[\]។៕៖\-–—…]+/g, ' ').trim();

  // ── State ──
  const items = [];
  let seq = 0;
  let running = false;
  let batch = [];           // ids in the current batch (a finished batch is replaced by the next drop)
  let chunk = CHUNKS.includes(Number(store.get(CHUNK_KEY))) ? Number(store.get(CHUNK_KEY)) : 15;
  let root = null;
  const ui = {};
  const drag = { depth: 0, last: 0, on: false, count: 0, watchdog: 0 };
  const rec = { state: 'idle', mr: null, stream: null, chunks: [], t0: 0, ctx: null, analyser: null, raf: 0, discard: false };
  let ticker = 0;

  // ── Rendering: panel skeleton ──
  function renderPanel() {
    root.innerHTML = `
      <div class="up-head">
        <header class="page-header">
          <h1 class="page-title">Transcribe a file</h1>
          <p class="page-desc">Any audio or video, any length. It is converted to 16 kHz mono audio for the model, then transcribed as you watch.</p>
        </header>
        <div class="up-chunk">
          <span class="up-chunk-label" id="up-chunk-label">Chunk length</span>
          <div class="segmented" role="radiogroup" aria-labelledby="up-chunk-label">
            ${CHUNKS.map((c) => `<button type="button" role="radio" data-chunk="${c}" aria-checked="${c === chunk}" tabindex="${c === chunk ? 0 : -1}">${c} s</button>`).join('')}
          </div>
        </div>
      </div>

      <div class="up-dz" data-state="idle" tabindex="0" role="button" aria-label="Add audio or video files. Drag and drop, or press Enter to browse.">
        <svg class="up-dz-border" aria-hidden="true" focusable="false"><rect x="0" y="0" width="100%" height="100%" rx="18" ry="18"/></svg>
        <input type="file" multiple hidden class="up-input" tabindex="-1">
        <div class="up-dz-body"></div>
        <div class="up-dz-drop" aria-hidden="true">
          <div class="up-dz-icon">${icon('upload', 32)}</div>
          <h3 class="up-dz-title"></h3>
          <p class="up-dz-sub">They start right away, one after another</p>
        </div>
      </div>

      <section class="up-queue" hidden aria-label="Files">
        <div class="up-queue-head">
          <h2 class="up-queue-title">Files <span class="up-queue-count"></span></h2>
          <div class="up-queue-actions">
            <button type="button" class="btn btn-secondary btn-sm up-retry-all" hidden>${icon('refresh', 15)}Retry failed</button>
            <button type="button" class="btn btn-ghost btn-sm up-clear" hidden>Clear finished</button>
          </div>
        </div>
        <div class="up-list"></div>
      </section>

      <p class="sr-only up-live" role="status" aria-live="polite"></p>`;

    ui.dz = root.querySelector('.up-dz');
    ui.dzBody = root.querySelector('.up-dz-body');
    ui.dzDropTitle = root.querySelector('.up-dz-drop .up-dz-title');
    ui.input = root.querySelector('.up-input');
    ui.queue = root.querySelector('.up-queue');
    ui.list = root.querySelector('.up-list');
    ui.count = root.querySelector('.up-queue-count');
    ui.clear = root.querySelector('.up-clear');
    ui.retryAll = root.querySelector('.up-retry-all');
    ui.live = root.querySelector('.up-live');
    ui.seg = root.querySelector('.up-chunk .segmented');

    bindDropzone();
    bindChunk();
    ui.clear.addEventListener('click', clearFinished);
    ui.retryAll.addEventListener('click', () => items.filter(retryable).forEach(retry));
    ui.input.addEventListener('change', () => {
      const picked = Array.from(ui.input.files || []);
      ui.input.value = ''; // picking the same file again must still fire a change
      if (picked.length) addFiles(picked);
    });
    paintDropzone(true);
  }

  function bindChunk() {
    const pick = (btn, focus) => {
      chunk = Number(btn.dataset.chunk) || 15;
      store.set(CHUNK_KEY, String(chunk));
      ui.seg.querySelectorAll('[role=radio]').forEach((b) => {
        const on = b === btn;
        b.setAttribute('aria-checked', String(on));
        b.tabIndex = on ? 0 : -1;
      });
      if (focus) btn.focus();
    };
    ui.seg.addEventListener('click', (e) => { const b = e.target.closest('[role=radio]'); if (b) pick(b); });
    ui.seg.addEventListener('keydown', (e) => {
      const btns = Array.from(ui.seg.querySelectorAll('[role=radio]'));
      const i = btns.indexOf(document.activeElement);
      if (i < 0) return;
      let j = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % btns.length;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + btns.length) % btns.length;
      if (j >= 0) { e.preventDefault(); pick(btns[j], true); }
    });
  }

  // ── Dropzone ──
  const hasFiles = (e) => Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files');

  // A dropped folder arrives as an empty "file" that cannot be read, so folders are counted and left out.
  function readDrop(dt) {
    const list = Array.from(dt.items || []);
    if (!list.length || !list.every((it) => it.kind === 'file')) return { files: Array.from(dt.files || []), folders: 0 };
    const files = [];
    let folders = 0;
    list.forEach((it) => {
      const entry = it.webkitGetAsEntry && it.webkitGetAsEntry();
      if (entry && entry.isDirectory) folders += 1;
      else { const f = it.getAsFile(); if (f) files.push(f); }
    });
    return { files, folders };
  }

  function setDragging(on) {
    if (drag.on === on) return;
    drag.on = on;
    clearInterval(drag.watchdog);
    // A drag that leaves the window can miss its last dragleave, so a watchdog ends it
    if (on) drag.watchdog = setInterval(() => { if (Date.now() - drag.last > 1500) { drag.depth = 0; setDragging(false); } }, 500);
    paintDropzone();
  }

  function bindDropzone() {
    const dz = ui.dz;
    // A file dropped outside the box would make the browser open it and leave the page (and any running job)
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

    dz.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      drag.depth += 1;
      drag.last = Date.now();
      drag.count = (e.dataTransfer.items && e.dataTransfer.items.length) || 0;
      setDragging(true);
    });
    dz.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      drag.last = Date.now();
      if (!drag.on) setDragging(true);
    });
    dz.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      drag.depth = Math.max(0, drag.depth - 1);
      if (drag.depth === 0) setDragging(false);
    });
    dz.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      drag.depth = 0;
      setDragging(false);
      const { files, folders } = readDrop(e.dataTransfer);
      if (folders > 0) {
        toast(folders === 1 ? "Folders can't be transcribed, so it was skipped. Drop the files inside it instead."
          : `Folders can't be transcribed, so ${folders} were skipped. Drop the files inside them instead.`, 'warning');
      }
      if (files.length) addFiles(files);
    });
    dz.addEventListener('click', (e) => {
      if (rec.state !== 'idle' || e.target.closest('button, a, audio, video')) return;
      openPicker();
    });
    dz.addEventListener('keydown', (e) => {
      if (e.target !== dz || rec.state !== 'idle') return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); }
    });
    ui.dzBody.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      e.stopPropagation();
      const act = b.dataset.act;
      if (act === 'browse') openPicker();
      else if (act === 'record') startRecording();
      else if (act === 'stop') stopRecording(false);
      else if (act === 'discard') stopRecording(true);
      else if (act === 'retry') items.filter(retryable).forEach(retry);
    });
  }

  function openPicker() { ui.input.click(); }

  function batchItems() { return items.filter((it) => batch.includes(it.id)); }

  function dzState() {
    if (drag.on) return 'dragover';
    if (rec.state !== 'idle') return 'recording';
    if (running || items.some((it) => it.status === 'processing')) return 'working';
    const b = batchItems();
    if (!b.length) return 'idle';
    return b.some((it) => it.status === 'error') ? 'error' : b.every((it) => it.status === 'cancelled') ? 'idle' : 'success';
  }

  let dzKey = '';
  function paintDropzone(force) {
    if (!ui.dz) return;
    const state = dzState();
    const compact = items.length > 0;
    ui.dz.dataset.state = state;
    ui.dz.classList.toggle('is-compact', compact);
    const interactive = state !== 'recording';
    ui.dz.setAttribute('role', interactive ? 'button' : 'group');
    ui.dz.tabIndex = interactive ? 0 : -1;
    ui.dz.setAttribute('aria-label', interactive ? 'Add audio or video files. Drag and drop, or press Enter to browse.' : 'Recording from the microphone');
    ui.dzDropTitle.textContent = drag.count > 1 ? `Release to transcribe ${drag.count} files` : 'Release to transcribe';
    if (state === 'dragover') return; // the overlay covers the box; the body underneath is never swapped mid-drag

    const b = batchItems();
    const total = b.length;
    const done = b.filter((it) => it.status === 'done').length;
    const failed = b.filter((it) => it.status === 'error').length;
    // "File 2 of 3" counts only files that really run (not the ones refused before upload)
    const runs = b.filter((it) => !it.rejected);
    const finished = runs.filter((it) => ['done', 'error', 'cancelled'].includes(it.status)).length;
    const index = Math.min(runs.length, finished + 1);
    const key = `${state}|${compact}|${total}|${done}|${failed}|${index}|${rec.state}`;
    if (!force && key === dzKey) return;
    dzKey = key;

    const buttons = (primary) => `
      <div class="up-dz-actions">
        <button type="button" class="btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="browse">${icon('upload', 15)}Browse files</button>
        <button type="button" class="btn btn-secondary btn-sm" data-act="record">${icon('mic', 15)}Record from microphone</button>
      </div>`;
    let html;
    if (state === 'recording') {
      html = `
        <div class="up-dz-body-in up-rec" key="rec">
          <div class="up-rec-head"><span class="up-rec-dot" aria-hidden="true"></span><span>${rec.state === 'starting' ? 'Opening the microphone' : 'Recording'}</span></div>
          <div class="up-rec-time" aria-live="off">0:00</div>
          <div class="up-rec-meter" aria-hidden="true">${'<i></i>'.repeat(9)}</div>
          <p class="up-dz-sub">Speak normally. When you stop, the recording joins the queue and is transcribed.</p>
          <div class="up-dz-actions">
            <button type="button" class="btn btn-danger btn-sm" data-act="stop" ${rec.state === 'starting' ? 'disabled' : ''}><span class="up-stop-sq" aria-hidden="true"></span>Stop and transcribe</button>
            <button type="button" class="btn btn-ghost btn-sm" data-act="discard">Discard</button>
          </div>
        </div>`;
    } else if (state === 'working') {
      html = `
        <div class="up-dz-body-in">
          <div class="up-dz-icon is-working" aria-hidden="true"><span class="up-eq">${'<i></i>'.repeat(5)}</span></div>
          <div class="up-dz-text">
            <h3 class="up-dz-title">${runs.length > 1 ? `Transcribing file ${index} of ${runs.length}` : 'Transcribing your file'}</h3>
            <p class="up-dz-sub">Drop more files to add them to the queue</p>
          </div>
          ${buttons(false)}
        </div>`;
    } else if (state === 'success' && compact) {
      html = `
        <div class="up-dz-body-in">
          <div class="up-dz-icon is-success" aria-hidden="true">${successCheck(30)}</div>
          <div class="up-dz-text">
            <h3 class="up-dz-title">${total > 1 ? `All ${total} files transcribed` : 'Transcribed'}</h3>
            <p class="up-dz-sub">Drop more files or record to keep going</p>
          </div>
          ${buttons(true)}
        </div>`;
    } else if (state === 'error' && compact) {
      html = `
        <div class="up-dz-body-in">
          <div class="up-dz-icon is-danger" aria-hidden="true">${icon('alert', 28)}</div>
          <div class="up-dz-text">
            <h3 class="up-dz-title">${failed === total ? (total === 1 ? "That file couldn't be transcribed" : "These files couldn't be transcribed") : `${done} of ${total} transcribed`}</h3>
            <p class="up-dz-sub">${failed === 1 ? '1 failed. The reason is shown below.' : `${failed} failed. The reasons are shown below.`}</p>
          </div>
          <div class="up-dz-actions">
            ${b.some(retryable) ? `<button type="button" class="btn btn-primary btn-sm" data-act="retry">${icon('refresh', 15)}Retry failed</button>` : ''}
            <button type="button" class="btn btn-secondary btn-sm" data-act="browse">${icon('upload', 15)}Browse files</button>
          </div>
        </div>`;
    } else if (compact) {
      html = `
        <div class="up-dz-body-in">
          <div class="up-dz-icon" aria-hidden="true">${icon('upload', 28)}</div>
          <div class="up-dz-text">
            <h3 class="up-dz-title">Drag and drop audio or video</h3>
            <p class="up-dz-sub">Any audio or video format · up to 3 GB</p>
          </div>
          ${buttons(true)}
        </div>`;
    } else {
      html = `
        <div class="up-dz-body-in">
          <div class="up-dz-icon" aria-hidden="true">${icon('upload', 32)}</div>
          <h3 class="up-dz-title">Drag and drop audio or video</h3>
          <p class="up-dz-sub">or click to browse. Several files are transcribed one after another.</p>
          ${buttons(false)}
          <p class="up-dz-hint">Any audio or video format · up to <strong>3 GB</strong></p>
        </div>`;
    }
    ui.dzBody.innerHTML = html;
    if (state === 'recording') paintRecording();
  }

  // ── Microphone recording (MediaRecorder): the recording joins the queue as a file ──
  async function startRecording() {
    if (rec.state !== 'idle') return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof window.MediaRecorder === 'undefined') {
      toast(micError(new Error(window.isSecureContext === false
        ? 'The microphone only works on localhost or https.' : 'This browser cannot record audio.')), 'error');
      return;
    }
    rec.state = 'starting';
    rec.discard = false;
    rec.chunks = [];
    paintDropzone();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      rec.state = 'idle';
      paintDropzone();
      toast(micError(err), 'error');
      return;
    }
    if (rec.state !== 'starting') { stream.getTracks().forEach((t) => t.stop()); return; } // discarded while asking
    const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    const mime = types.find((t) => window.MediaRecorder.isTypeSupported && window.MediaRecorder.isTypeSupported(t));
    let mr;
    try {
      mr = new window.MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      rec.state = 'idle';
      paintDropzone();
      toast(micError(err), 'error');
      return;
    }
    rec.mr = mr;
    rec.stream = stream;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
    mr.onstop = () => {
      const type = (mr.mimeType || mime || 'audio/webm').split(';')[0];
      const chunks = rec.chunks;
      const keep = !rec.discard && chunks.length;
      cleanupRecording();
      if (!keep) return;
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const name = `recording-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
      addFiles([new File(chunks, name, { type })]);
    };
    mr.start(1000);
    rec.t0 = Date.now();
    rec.state = 'recording';
    startMeter(stream);
    announce('Recording from the microphone');
    paintDropzone();
    ensureTicker();
  }

  function startMeter(stream) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      rec.ctx = new Ctx();
      const src = rec.ctx.createMediaStreamSource(stream);
      rec.analyser = rec.ctx.createAnalyser();
      rec.analyser.fftSize = 256;
      src.connect(rec.analyser);
      const data = new Uint8Array(rec.analyser.frequencyBinCount);
      const loop = () => {
        if (!rec.analyser) return;
        rec.analyser.getByteFrequencyData(data);
        const bars = ui.dzBody.querySelectorAll('.up-rec-meter i');
        const n = bars.length || 1;
        const span = Math.floor(data.length / 2 / n) || 1;
        bars.forEach((bar, i) => {
          let s = 0;
          for (let k = i * span; k < (i + 1) * span; k += 1) s += data[k];
          const v = Math.min(1, s / span / 160);
          bar.style.transform = `scaleY(${(0.15 + v * 0.85).toFixed(3)})`;
        });
        rec.raf = requestAnimationFrame(loop);
      };
      loop();
    } catch (e) { /* the meter is decoration only */ }
  }

  function stopRecording(discard) {
    if (rec.state === 'starting') { rec.state = 'idle'; paintDropzone(); return; }
    if (rec.state !== 'recording' || !rec.mr) return;
    rec.discard = Boolean(discard);
    try { rec.mr.stop(); } catch (e) { cleanupRecording(); }
    if (discard) toast('Recording discarded', 'info');
  }

  function cleanupRecording() {
    cancelAnimationFrame(rec.raf);
    if (rec.stream) rec.stream.getTracks().forEach((t) => t.stop());
    if (rec.ctx) { try { rec.ctx.close(); } catch (e) { /* closed */ } }
    rec.mr = null; rec.stream = null; rec.ctx = null; rec.analyser = null; rec.chunks = [];
    rec.state = 'idle';
    paintDropzone();
  }

  function paintRecording() {
    const t = ui.dzBody.querySelector('.up-rec-time');
    if (t) t.textContent = rec.state === 'recording' ? fmt((Date.now() - rec.t0) / 1000) : '0:00';
  }

  // ── Queue ──
  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const fresh = files.map((file) => {
      const info = typeInfo(file.name, file.type);
      const it = makeItem({ file, name: file.name || 'untitled', size: file.size, type: file.type || '', kind: info.kind });
      if (file.size > MAX_BYTES || file.size === 0) it.failedStep = 0;
      if (file.size > MAX_BYTES) {
        it.status = 'error'; it.errorCode = 'too_large'; it.rejected = true;
        it.error = `This file is ${fmtBytes(file.size)}, larger than the 3 GB limit`;
      } else if (file.size === 0) {
        it.status = 'error'; it.errorCode = 'empty'; it.rejected = true; it.error = 'This file is empty (0 bytes)';
      }
      return it;
    });
    items.push(...fresh);
    const ids = fresh.map((it) => it.id);
    batch = running ? batch.concat(ids) : ids; // while running, new files join the running batch
    fresh.forEach((it) => {
      buildCard(it);
      paint(it);
      if (it.status === 'error') toast(`${it.name} was skipped: ${it.error}`, 'warning');
    });
    const ok = fresh.filter((it) => it.status === 'pending').length;
    if (ok && running) announce(ok === 1 ? `${fresh[0].name} joined the queue` : `${ok} files joined the queue`);
    paintQueue();
    if (ok) run();
  }

  async function run() {
    if (running) return;
    running = true;
    paintQueue();
    ensureTicker();
    try {
      for (;;) {
        const next = items.find((it) => it.status === 'pending');
        if (!next) break;
        await processOne(next);
      }
    } finally {
      running = false;
    }
    batchFinished();
    paintQueue();
  }

  function batchFinished() {
    const b = batchItems().filter((it) => it.status !== 'cancelled');
    if (b.length < 2) return; // a single file already said so on its own card
    const done = b.filter((it) => it.status === 'done');
    const failed = b.length - done.length;
    toast(failed ? `${done.length} of ${b.length} files transcribed, ${failed} failed` : `All ${b.length} files transcribed`, failed ? 'warning' : 'success');
    announce(failed ? `Queue finished. ${done.length} of ${b.length} files transcribed.` : `Queue finished. All ${b.length} files transcribed.`);
  }

  function setExpanded(it, on) {
    it.expanded = on;
    if (it.el) {
      it.el.card.classList.toggle('is-collapsed', !on);
      it.el.toggle.setAttribute('aria-expanded', String(on));
      it.el.toggle.setAttribute('aria-label', `${on ? 'Collapse' : 'Expand'} ${it.name}`);
      it.el.retry.hidden = !retryable(it) || on;
    }
  }

  async function processOne(it) {
    // The new active file opens; finished files the user has not touched fold away
    items.forEach((o) => { if (o !== it && o.expanded && !o.userToggled && ['done', 'error', 'cancelled'].includes(o.status)) setExpanded(o, false); });
    Object.assign(it, {
      status: 'uploading', stage: null, step: 0, failedStep: -1, uploadPct: 0, loaded: 0, speed: 0, eta: 0, jobId: null,
      job: null, since: 0, segments: [], error: null, errorCode: null, cancelling: false, netFails: 0, shownPct: 0,
      lastChange: Date.now(), stallSince: 0, startedAt: Date.now(), uploadedAt: 0,
    });
    // Every selected model runs on the file; the selection is read when the file starts, like the language
    it.models = selectedModels();
    it.runs = (it.models.length ? it.models : [null]).map(newRun);
    it.segments = it.runs[0].segments;
    it.langs = it.runs[0].langs;
    it.sel = 0;
    it.view = 'cmp';
    it.userPicked = false;
    it.resetAt = 0;
    it.hasRuns = false;
    it.busy = null;
    it.errOpen = {};
    resetResults(it);
    buildRunsUI(it);
    setExpanded(it, true);
    paint(it);
    paintQueue();
    announce(`Uploading ${it.name}`);
    try {
      it.jobId = await upload(it);
    } catch (err) {
      it.xhr = null;
      if (err && err.aborted) setCancelled(it);
      else setError(it, (err && err.code) || 'network', (err && err.message) || 'Upload failed');
      return;
    }
    it.xhr = null;
    it.status = 'processing';
    it.stage = 'queued';
    it.step = S_QUEUE;
    it.lastChange = Date.now();
    paint(it);
    if (it.cancelRequested) cancel(it);
    await poll(it);
  }

  function upload(it) {
    return new Promise((resolve, reject) => {
      const c = cfg();
      const fd = new FormData();
      fd.append('file', it.file, it.name);
      // `model` is the primary one (an older server only knows it); `models` asks for all of them
      const primary = it.models[0] || c.model;
      if (primary) fd.append('model', primary);
      if (it.models.length > 1) fd.append('models', it.models.join(','));
      fd.append('language', c.language || 'auto');
      fd.append('chunk', String(chunk));
      const xhr = new XMLHttpRequest();
      it.xhr = xhr;
      const tr = { lastTime: Date.now(), lastLoaded: 0, samples: [] };
      xhr.open('POST', '/api/transcribe');
      xhr.upload.onprogress = (e) => {
        const total = e.lengthComputable && e.total ? e.total : it.size;
        const loaded = e.loaded || 0;
        const now = Date.now();
        const secs = (now - tr.lastTime) / 1000;
        const bytes = loaded - tr.lastLoaded;
        // Speed is the average of the last few samples, so it does not jump around
        if (secs > 0.1 && bytes > 0) {
          tr.samples.push(bytes / secs);
          if (tr.samples.length > 5) tr.samples.shift();
          tr.lastTime = now;
          tr.lastLoaded = loaded;
        }
        it.speed = tr.samples.length ? tr.samples.reduce((a, b) => a + b, 0) / tr.samples.length : 0;
        const left = it.speed > 0 ? Math.max(0, (total - loaded) / it.speed) : 0;
        it.loaded = loaded;
        it.uploadPct = Math.max(it.uploadPct, total ? (loaded / total) * 100 : 0); // never a step back
        it.eta = left >= 5 || it.uploadPct >= 90 ? left : 0;
        it.lastChange = now;
        paint(it);
      };
      xhr.upload.onload = () => { it.uploadPct = 100; it.loaded = it.size; it.uploadedAt = Date.now(); it.lastChange = Date.now(); paint(it); };
      xhr.onload = () => {
        let body = null;
        try { body = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300 && body && body.id) { resolve(String(body.id)); return; }
        let msg = body && body.detail;
        if (Array.isArray(msg)) msg = msg.map((d) => d && (d.msg || d.message)).filter(Boolean).join('; ');
        const err = new Error(typeof msg === 'string' && msg ? msg : `The server answered ${xhr.status} ${xhr.statusText || ''}`.trim());
        err.code = xhr.status === 413 ? 'too_large' : (body && body.error_code) || 'upload';
        if (xhr.status === 413 && !(typeof msg === 'string' && msg)) err.message = 'Larger than the 3 GB limit';
        reject(err);
      };
      xhr.onerror = () => { const e = new Error("Couldn't reach the server"); e.code = 'network'; reject(e); };
      xhr.onabort = () => { const e = new Error('Cancelled'); e.aborted = true; reject(e); };
      xhr.send(fd);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function poll(it) {
    if (it.polling) return; // a run retried on a finished job starts polling again; never two loops at once
    it.polling = true;
    try { await pollLoop(it); } finally { it.polling = false; }
  }

  async function pollLoop(it) {
    for (;;) {
      if (it.status !== 'processing') return;
      let j;
      const sentAt = Date.now();
      try {
        const runsQ = isMulti(it) ? `&since_runs=${it.runs.map((r) => r.segments.length).join(',')}` : '';
        const r = await fetch(`/api/job/${encodeURIComponent(it.jobId)}?since=${it.since}${runsQ}`, { cache: 'no-store' });
        if (r.status === 404) { setError(it, 'lost', 'The server no longer knows this job (was it restarted?)'); return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        j = await r.json();
        it.netFails = 0;
      } catch (err) {
        it.netFails += 1;
        if (it.netFails >= 10) { setError(it, 'network', "Lost contact with the server"); return; }
        await sleep(POLL_MS * 2);
        continue;
      }
      if (it.status !== 'processing') return;
      // An answer to a request sent before a run was reset still describes the old run: ask again
      if (sentAt <= (it.resetAt || 0)) continue;
      applyJob(it, j || {});
      if (it.status !== 'processing') return;
      await sleep(POLL_MS);
    }
  }

  function applyJob(it, j) {
    const prev = it.job || {};
    it.job = Object.assign({}, prev, j);
    const stage = j.stage || j.status || it.stage || 'queued';
    if (!it.runs[0].key && j.model) { it.runs[0].key = String(j.model); paintRunNames(it); }
    // A server without `runs` ran only the primary model: the card falls back to the one-model look
    if (isMulti(it) && !Array.isArray(j.runs)) collapseRuns(it);
    // The chunks are known once speech is found: one row per chunk, made now (with the chunking animation)
    if (Array.isArray(j.chunks) && j.chunks.length && !it.chunks) onChunks(it, j.chunks);
    it.hasRuns = Array.isArray(j.runs);
    let segs = Array.isArray(j.segments) ? j.segments : [];
    if (isMulti(it)) applyRuns(it, j.runs, stage);
    else {
      if (it.hasRuns) applyRuns(it, j.runs.slice(0, 1), stage, true); // status and error only: text comes from `segments`
      if (isNum(j.total_segments) && j.total_segments < it.segments.length) {
        // The server's list got shorter (its run started over): drop ours and ask for everything again
        resetRun(it, 0, it.runs[0].key, true);
        j = Object.assign({}, j, { segments: [], total_segments: 0 });
      } else if (segs.length) addSegments(it, it.runs[0], segs);
    }
    it.since = isNum(j.total_segments) ? j.total_segments : it.since + segs.length;
    paintSlots(it);

    if (j.media && it.kind !== j.media.kind && (j.media.kind === 'video' || j.media.kind === 'audio')) {
      it.kind = j.media.kind;
      paintBadge(it);
    }
    if (j.converted && j.converted.url && !prev.converted) onConverted(it);

    const runKey = isMulti(it) ? it.runs.map((r) => `${r.stage}:${r.segments.length}:${Math.round(r.progress * 1000)}`).join(',') : '';
    const key = `${stage}|${j.stage_progress}|${j.windows_done}|${it.since}|${j.message}|${runKey}`;
    if (key !== it.lastKey) { it.lastKey = key; it.lastChange = Date.now(); }

    if (stage === 'done') { finish(it); return; }
    if (stage === 'error') { setError(it, j.error_code || 'internal', j.error || 'Something went wrong while transcribing'); return; }
    if (stage === 'cancelled') { setCancelled(it); return; }
    if (it.stage !== stage) {
      it.stage = stage;
      announce(`${it.name}: ${j.message || STAGE_TEXT[stage] || stage}`);
    }
    it.step = STAGE_STEP[stage] != null ? STAGE_STEP[stage] : it.step;
    paint(it);
  }

  function finish(it) {
    it.status = 'done';
    it.stage = 'done';
    it.step = STEPS.length;
    it.cancelling = false;
    settleRuns(it, 'done');
    if (isMulti(it) && !it.userPicked && shownRun(it).stage !== 'done') {
      const ok = it.runs.findIndex((r) => r.stage === 'done');
      if (ok >= 0) selectRun(it, ok);
    }
    paint(it);
    renderStats(it);
    const n = it.segments.length;
    const alone = batchItems().filter((o) => !o.rejected).length <= 1;
    if (isMulti(it)) {
      const ok = it.runs.filter((r) => r.stage === 'done').length;
      const bad = it.runs.filter((r) => r.stage === 'error');
      const msg = bad.length
        ? `${it.name} is transcribed with ${ok} of ${it.runs.length} models. ${bad.map((r) => modelName(r.key)).join(', ')} failed.`
        : `${it.name} is transcribed with ${it.runs.length} models`;
      if (alone && !it.quiet) toast(msg, bad.length ? 'warning' : 'success');
      announce(msg);
    } else {
      if (alone && !it.quiet) toast(n ? `${it.name} is transcribed · ${n} segment${n === 1 ? '' : 's'}` : `${it.name}: no speech found`, n ? 'success' : 'info');
      announce(`${it.name} is transcribed`);
    }
    paintQueue();
  }

  // Stages can be skipped between polls, so the step a job reached is read from what it produced
  function reachedStep(it, code) {
    if (it.status === 'uploading') return 0;
    const j = it.job || {};
    let s = Math.max(S_QUEUE, it.step);
    // Left the queue: it was read (media), or the file itself was the problem (no sound, not media, empty)
    if (j.media || ['no_audio', 'unreadable', 'empty'].includes(code)) s = Math.max(s, S_CONVERT);
    if (j.converted) s = Math.max(s, S_DETECT);
    if (isNum(j.windows) || (it.hasRuns && it.runs.some((r) => r.started))) s = Math.max(s, S_TRANSCRIBE);
    if (it.segments.length || (isNum(j.windows_done) && j.windows_done > 0)) s = Math.max(s, S_TRANSCRIBE);
    return s;
  }

  function setError(it, code, msg) {
    it.failedStep = reachedStep(it, code);
    it.status = 'error';
    it.errorCode = code || 'internal';
    it.error = msg || 'Something went wrong';
    it.cancelling = false;
    settleRuns(it, 'error');
    // A model that failed says it in a few words (its full reason is on the card)
    const failed = it.hasRuns ? it.runs.filter((r) => r.stage === 'error') : [];
    it.shortError = failed.length && it.runs.every((r) => r.stage === 'error' || r.stage === 'cancelled')
      ? (failed.length === 1 ? `${failTitle(failed[0])} (${modelName(failed[0].key)})` : 'every model failed') : null;
    paint(it);
    if (!it.quiet && batchItems().filter((o) => !o.rejected).length <= 1) toast(`Couldn't transcribe ${it.name}: ${it.shortError || it.error}`, 'error');
    paintQueue();
    announce(`${it.name} failed: ${it.error}`);
  }

  function setCancelled(it) {
    it.failedStep = reachedStep(it);
    it.status = 'cancelled';
    it.cancelling = false;
    settleRuns(it, 'cancelled');
    paint(it);
    paintQueue();
    announce(`${it.name} cancelled`);
  }

  async function cancel(it) {
    if (it.status === 'uploading') {
      it.cancelRequested = true;
      if (it.xhr) it.xhr.abort();
      return;
    }
    if (it.status !== 'processing' || !it.jobId || it.cancelling) return;
    it.cancelling = true;
    paint(it);
    try {
      const r = await fetch(`/api/job/${encodeURIComponent(it.jobId)}/cancel`, { method: 'POST' });
      if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`);
      if (r.status === 404) setCancelled(it);
    } catch (err) {
      it.cancelling = false;
      paint(it);
      toast(`Couldn't cancel ${it.name}. Try again.`, 'error');
    }
  }

  // Retrying cannot help a file that has no sound, is not media, is empty or too large
  const FINAL = new Set(['too_large', 'no_audio', 'unreadable', 'empty']);
  const retryable = (it) => Boolean(it.file) && ((it.status === 'error' && !FINAL.has(it.errorCode) && it.size > 0) || it.status === 'cancelled');

  function retry(it) {
    if (!retryable(it)) return;
    it.status = 'pending';
    it.step = -1;
    it.failedStep = -1;
    it.error = null;
    it.errorCode = null;
    it.cancelRequested = false;
    if (!batch.includes(it.id)) batch = running ? batch.concat(it.id) : [it.id];
    paint(it);
    paintQueue();
    run();
  }

  function removeItem(it) {
    if (it.status === 'uploading' || it.status === 'processing') return;
    const i = items.indexOf(it);
    if (i >= 0) items.splice(i, 1);
    batch = batch.filter((id) => id !== it.id);
    if (it.player) { try { it.player.pause(); } catch (e) { /* gone */ } }
    if (it.objectUrl) URL.revokeObjectURL(it.objectUrl);
    if (it.el) it.el.card.remove();
    paintQueue();
  }

  function clearFinished() {
    items.filter((it) => ['done', 'error', 'cancelled'].includes(it.status)).forEach(removeItem);
    if (!items.length) batch = [];
    paintQueue();
  }

  function paintQueue() {
    items.forEach((it) => { if (it.status === 'pending') paint(it); });
    ui.queue.hidden = items.length === 0;
    ui.count.textContent = items.length ? `(${items.length})` : '';
    ui.clear.hidden = !items.some((it) => ['done', 'error', 'cancelled'].includes(it.status));
    ui.retryAll.hidden = running || items.filter(retryable).length < 2;
    paintDropzone();
  }

  // ── Card ──
  function buildCard(it) {
    const card = document.createElement('article');
    card.className = 'glass-card up-card is-collapsed';
    card.dataset.status = it.status;
    card.setAttribute('aria-label', it.name);
    card.innerHTML = `
      <div class="up-card-head">
        <span class="up-badge"></span>
        <div class="up-card-title">
          <div class="up-card-name" title="${esc(it.name)}">${esc(it.name)}</div>
          <div class="up-card-sub"><span class="up-size">${esc(fmtBytes(it.size))}</span><span class="up-card-state"></span></div>
        </div>
        <span class="up-card-check" aria-hidden="true"></span>
        <div class="up-card-actions">
          <button type="button" class="btn btn-secondary btn-sm up-cancel">Stop</button>
          <button type="button" class="btn btn-secondary btn-sm up-retry">${icon('refresh', 15)}Retry</button>
          <button type="button" class="icon-btn up-remove" aria-label="Remove ${esc(it.name)}">${icon('x', 16)}</button>
          <button type="button" class="icon-btn up-toggle" aria-expanded="false" aria-label="Expand ${esc(it.name)}">${icon('chevron', 18)}</button>
        </div>
      </div>
      <div class="up-card-body">
        <div class="up-chips" aria-label="File details"></div>
        <ol class="up-steps" aria-label="Progress steps">
          ${STEPS.map((s, i) => `
            <li class="up-step" data-state="pending" data-step="${s.key}">
              <span class="up-step-dot"><span class="up-step-icon">${icon(s.icon, 16)}</span></span>
              <span class="up-step-label">${s.label}</span>
              <span class="up-step-pct"></span>
              ${i < STEPS.length - 1 ? '<span class="up-step-line" aria-hidden="true"><i></i></span>' : ''}
            </li>`).join('')}
        </ol>
        <div class="up-progress">
          <div class="up-visual" aria-hidden="true"></div>
          <div class="up-percent" aria-hidden="true"><span class="up-percent-n">0</span><span>%</span></div>
          <div class="up-percent-of" aria-hidden="true">overall</div>
          <div class="progress up-bar" role="progressbar" aria-label="Overall progress for ${esc(it.name)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="progress-bar is-active" style="width:0%"></div>
          </div>
          <p class="up-meta"></p>
          <p class="up-detail" hidden></p>
          <div class="up-qbox" hidden></div>
          <p class="up-reassure"><span class="processing-pulse up-reassure-text"></span><span class="dot-animation">...</span></p>
        </div>
        <ul class="up-runs" hidden aria-label="Models"></ul>
        <div class="up-error" role="alert" hidden></div>
        <div class="up-results" hidden>
          <div class="up-wave-box" hidden>
            <div class="up-wave-head">
              <span class="up-wave-title">${icon('wave', 14)}Recording <span class="up-wave-dur"></span></span>
              <span class="up-wave-legend" aria-live="off"></span>
              <span class="up-wave-tools">
                <button type="button" class="up-wave-follow" hidden title="Follow the chunk being transcribed (or the playhead) again">${icon('play', 11)}Follow</button>
                <button type="button" class="up-zoom" data-zoom="out" title="Zoom out" aria-label="Zoom out of the waveform"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/></svg></button>
                <button type="button" class="up-zoom" data-zoom="in" title="Zoom in" aria-label="Zoom in on the waveform"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12M12 6v12"/></svg></button>
                <button type="button" class="up-zoom is-text" data-zoom="fit" title="Fit the whole recording" aria-label="Fit the whole recording" aria-pressed="false">Fit</button>
              </span>
            </div>
            <div class="up-wave-view">
              <div class="up-wave-stage">
                <div class="up-wave-track">
                  <canvas class="up-wave-canvas" aria-hidden="true"></canvas>
                  <div class="up-wave-regions" role="group" aria-label="Chunks of ${esc(it.name)}: choose one to play it"></div>
                  <span class="up-wave-playhead" hidden aria-hidden="true"></span>
                </div>
              </div>
            </div>
            <div class="up-wave-mini" hidden tabindex="0" role="scrollbar" aria-orientation="horizontal" aria-label="Overview of the whole recording: drag or click to move, or use the arrow keys">
              <div class="up-mini-chunks"></div><div class="up-mini-view"></div>
            </div>
          </div>
          <div class="up-player"></div>
          <div class="up-transcript-wrap">
            <div class="up-transcript-head">
              <h3>Transcript</h3>
              <span class="up-seg-count"></span>
              <div class="segmented up-textview" role="radiogroup" aria-label="Show the text as" hidden>
                <button type="button" role="radio" data-tv="full" aria-checked="true" tabindex="0">${icon('file', 14)}Full text</button>
                <button type="button" role="radio" data-tv="lines" aria-checked="false" tabindex="-1">${icon('text', 14)}Lines</button>
              </div>
              <div class="segmented up-view" role="radiogroup" aria-label="How to show the results" hidden>
                <button type="button" role="radio" data-view="cmp" aria-checked="true" tabindex="0">${icon('columns', 14)}Side by side</button>
                <button type="button" role="radio" data-view="one" aria-checked="false" tabindex="-1">${icon('text', 14)}One model</button>
              </div>
            </div>
            <div class="up-tabs" role="tablist" aria-label="Models" hidden></div>
            <div class="up-fail up-tab-alert" hidden></div>
            <div class="up-cmp" role="region" tabindex="0" aria-label="Side-by-side comparison of ${esc(it.name)}" hidden>
              <table class="up-cmp-table">
                <thead><tr></tr></thead>
                <tbody></tbody>
              </table>
            </div>
            <div class="up-transcript" id="up-tp-${it.id}" tabindex="0" aria-label="Transcript of ${esc(it.name)}" aria-live="off"></div>
            <div class="up-plain" hidden></div>
          </div>
          <div class="up-stats" hidden></div>
          <div class="up-exports" hidden>
            <span class="up-exp-group up-exp-model" hidden>
              <label class="up-exp-label" for="up-exp-${it.id}">Export</label>
              <select class="up-select" id="up-exp-${it.id}"></select>
            </span>
            <button type="button" class="btn btn-secondary btn-sm" data-exp="copy">${icon('copy', 15)}Copy</button>
            <button type="button" class="btn btn-secondary btn-sm" data-exp="line">${icon('copy', 15)}Copy as one line</button>
            <button type="button" class="btn btn-secondary btn-sm" data-exp="txt">${icon('download', 15)}.txt</button>
            <button type="button" class="btn btn-secondary btn-sm" data-exp="srt">${icon('download', 15)}.srt</button>
            <button type="button" class="btn btn-secondary btn-sm" data-exp="vtt">${icon('download', 15)}.vtt</button>
            <span class="up-exp-group up-exp-cmp" hidden>
              <span class="up-exp-sep" aria-hidden="true"></span>
              <button type="button" class="btn btn-secondary btn-sm" data-exp="table">${icon('copy', 15)}Copy table</button>
              <button type="button" class="btn btn-secondary btn-sm" data-exp="csv">${icon('download', 15)}Comparison .csv</button>
            </span>
            <a class="btn btn-secondary btn-sm up-wav" hidden download>${icon('audio', 15)}Converted audio (.wav)</a>
          </div>
        </div>
        <div class="up-log" hidden>
          <button type="button" class="up-log-toggle" aria-expanded="false" aria-controls="up-log-${it.id}">${icon('chevron', 15)}<span>Details</span><span class="up-log-count"></span><span class="up-log-last"></span></button>
          <ol class="up-log-list" id="up-log-${it.id}" aria-label="What happened to ${esc(it.name)}" hidden></ol>
        </div>
      </div>`;
    const q = (s) => card.querySelector(s);
    it.el = {
      card, badge: q('.up-badge'), state: q('.up-card-state'), check: q('.up-card-check'),
      cancel: q('.up-cancel'), retry: q('.up-retry'), remove: q('.up-remove'), toggle: q('.up-toggle'),
      chips: q('.up-chips'), steps: Array.from(card.querySelectorAll('.up-step')), progress: q('.up-progress'),
      visual: q('.up-visual'), pct: q('.up-percent-n'), bar: q('.up-bar'), barFill: q('.up-bar .progress-bar'),
      meta: q('.up-meta'), reassure: q('.up-reassure'), reassureText: q('.up-reassure-text'), error: q('.up-error'),
      results: q('.up-results'), player: q('.up-player'), transcript: q('.up-transcript'), segCount: q('.up-seg-count'),
      stats: q('.up-stats'), exports: q('.up-exports'), wav: q('.up-wav'),
      runs: q('.up-runs'), view: q('.up-view'), tabs: q('.up-tabs'), cmp: q('.up-cmp'), cmpHead: q('.up-cmp-table thead tr'),
      cmpBody: q('.up-cmp-table tbody'), cmpTable: q('.up-cmp-table'), transcriptHead: q('.up-transcript-head h3'),
      expModel: q('.up-exp-model'), expSelect: q('.up-select'), expCmp: q('.up-exp-cmp'), tabAlert: q('.up-tab-alert'),
      textView: q('.up-textview'), plain: q('.up-plain'),
      waveBox: q('.up-wave-box'), waveStage: q('.up-wave-stage'), waveView: q('.up-wave-view'), waveTrack: q('.up-wave-track'),
      waveCanvas: q('.up-wave-canvas'), waveRegions: q('.up-wave-regions'), waveFollow: q('.up-wave-follow'),
      zoomIn: q('[data-zoom=in]'), zoomOut: q('[data-zoom=out]'), zoomFit: q('[data-zoom=fit]'),
      waveMini: q('.up-wave-mini'), miniChunks: q('.up-mini-chunks'), miniView: q('.up-mini-view'),
      wavePlayhead: q('.up-wave-playhead'), waveDur: q('.up-wave-dur'), waveLegend: q('.up-wave-legend'),
      detail: q('.up-detail'), qbox: q('.up-qbox'), log: q('.up-log'), logToggle: q('.up-log-toggle'), logList: q('.up-log-list'),
      logCount: q('.up-log-count'), logLast: q('.up-log-last'),
    };
    it.stepStates = STEPS.map(() => 'pending');
    it.visualKey = '';
    paintBadge(it);

    it.el.cancel.addEventListener('click', () => cancel(it));
    it.el.retry.addEventListener('click', () => retry(it));
    it.el.remove.addEventListener('click', () => removeItem(it));
    it.el.toggle.addEventListener('click', () => { it.userToggled = true; setExpanded(it, !it.expanded); });
    it.el.card.querySelector('.up-card-title').addEventListener('click', () => {
      if (it.status === 'pending') return;
      it.userToggled = true;
      setExpanded(it, !it.expanded);
    });
    it.el.exports.addEventListener('click', (e) => {
      const b = e.target.closest('[data-exp]');
      if (b) exportAs(it, b.dataset.exp);
    });
    it.el.error.addEventListener('click', (e) => {
      if (e.target.closest('[data-act=retry]')) retry(it);
      else if (e.target.closest('[data-act=restart]')) restartJob(it);
    });
    it.el.transcript.addEventListener('click', (e) => {
      const b = e.target.closest('.up-ts');
      if (b) seek(it, Number(b.dataset.t) || 0);
    });
    const userScroll = () => { it.userScrollAt = Date.now(); };
    it.el.transcript.addEventListener('wheel', userScroll, { passive: true });
    it.el.transcript.addEventListener('touchmove', userScroll, { passive: true });
    it.el.cmp.addEventListener('wheel', userScroll, { passive: true });
    it.el.cmp.addEventListener('touchmove', userScroll, { passive: true });
    it.el.cmp.addEventListener('click', (e) => {
      const b = e.target.closest('.up-ts');
      if (b) seek(it, Number(b.dataset.t) || 0);
    });
    bindMulti(it);
    bindRunActions(it);
    const pickTv = (v, focus) => {
      sessionTextView = v === 'full' ? 'full' : 'lines';
      items.forEach((o) => { if (o.el) paintTextView(o); });
      if (focus) { const b = it.el.textView.querySelector(`[data-tv="${sessionTextView}"]`); if (b) b.focus(); }
    };
    it.el.textView.addEventListener('click', (e) => { const b = e.target.closest('[role=radio]'); if (b) pickTv(b.dataset.tv); });
    it.el.textView.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      pickTv((sessionTextView || 'full') === 'full' ? 'lines' : 'full', true);
    });
    it.el.plain.addEventListener('click', (e) => {
      const b = e.target.closest('[data-plain-copy]');
      if (b) { copyPlain(it, Number(b.dataset.plainCopy) || 0); return; }
      const m = e.target.closest('[data-doc-k]');
      if (m && !m.disabled) { it.docSel = Number(m.dataset.docK) || 0; paintDoc(it); const f = it.el.plain.querySelector(`[data-doc-k="${it.docSel}"]`); if (f) f.focus(); return; }
      const sg = e.target.closest('.up-doc-seg');
      if (sg && !(window.getSelection && String(window.getSelection()).length)) seek(it, Number(sg.dataset.t) || 0);
    });
    it.el.plain.addEventListener('keydown', (e) => {
      if (!e.target.closest('.up-doc-models') || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const ks = it.runs.map((r, j) => j).filter((j) => it.runs[j].segments.length);
      const at = ks.indexOf(it.docSel);
      if (at < 0) return;
      e.preventDefault();
      it.docSel = ks[(at + (e.key === 'ArrowRight' ? 1 : ks.length - 1)) % ks.length];
      paintDoc(it);
      const f = it.el.plain.querySelector(`[data-doc-k="${it.docSel}"]`);
      if (f) f.focus();
    });
    it.el.waveRegions.addEventListener('click', (e) => {
      const b = e.target.closest('.up-region');
      if (!b || !it.chunks || Date.now() - (it.dragJustEnded || 0) < 250) return;
      seek(it, it.chunks[Number(b.dataset.i)].start);
      resumeFollow(it);
    });
    it.el.logToggle.addEventListener('click', () => {
      const open = it.el.logList.hidden;
      it.el.logList.hidden = !open;
      it.el.logToggle.setAttribute('aria-expanded', String(open));
      it.el.log.classList.toggle('is-open', open);
      if (open) it.el.logList.scrollTop = it.el.logList.scrollHeight;
    });
    it.el.qbox.addEventListener('click', (e) => {
      if (!e.target.closest('[data-act=activity]')) return;
      e.preventDefault();
      location.hash = '#activity';
    });
    ui.list.appendChild(card);
  }

  function paintBadge(it) {
    const info = typeInfo(it.name, it.type, it.kind === 'other' ? null : it.kind);
    it.el.badge.dataset.tone = info.tone;
    it.el.badge.innerHTML = `${icon(info.icon, 13)}${info.label}`;
  }

  function overallPct(it) {
    let p = 0;
    if (it.status === 'done') p = 100;
    else if (it.status === 'uploading') p = it.uploadPct * 0.1;
    else if (it.status === 'processing') p = 10 + 90 * clamp01(it.job && it.job.progress);
    else return it.shownPct;
    it.shownPct = Math.max(it.shownPct, Math.min(it.status === 'done' ? 100 : 99, p));
    return it.shownPct;
  }

  function stepPct(it, i) {
    const j = it.job || {};
    if (i === 0) return it.uploadPct;
    if (it.step !== i) return null;
    // Several models: the Transcribe step shows their combined progress (a finished or failed run counts as complete)
    if (i === S_TRANSCRIBE && isMulti(it)) return (it.runs.reduce((a, r) => a + (runFinished(r) ? 1 : clamp01(r.progress)), 0) / it.runs.length) * 100;
    // stage_progress moves while a batch is being decoded; whole chunks done only jump once per batch
    if (i === S_TRANSCRIBE && !isNum(j.stage_progress) && isNum(j.windows) && j.windows > 0 && isNum(j.windows_done)) return (j.windows_done / j.windows) * 100;
    if (i === S_QUEUE) return null;
    if (i === S_CONVERT && it.stage !== 'converting') return null;
    return isNum(j.stage_progress) ? j.stage_progress * 100 : null;
  }

  function stalled(it) {
    if (it.status === 'uploading') return it.uploadPct >= 99.5 || (Date.now() - it.lastChange > 4000 && it.uploadPct > 0);
    if (it.status !== 'processing') return false;
    const j = it.job || {};
    if (isMulti(it) && it.stage === 'transcribing') return Date.now() - it.lastChange > 4000;
    return !isNum(j.stage_progress) || it.stage === 'queued' || Date.now() - it.lastChange > 4000;
  }

  function paint(it) {
    const el = it.el;
    if (!el) return;
    const st = it.status;
    const active = st === 'uploading' || st === 'processing';
    el.card.dataset.status = st;
    el.card.classList.toggle('is-active', active);

    // Header line and actions
    const j = it.job || {};
    let line = '';
    if (st === 'pending') {
      const me = items.indexOf(it);
      const ahead = items.filter((o, k) => o.status === 'uploading' || o.status === 'processing' || (o.status === 'pending' && k < me)).length;
      line = ahead ? `Queued · ${ahead === 1 ? 'next in line' : `${ahead} files ahead`}` : 'Queued';
    } else if (st === 'uploading') line = it.uploadPct >= 99.5 ? 'Uploaded · saving on the server' : `Uploading · ${Math.floor(it.uploadPct)}%`;
    else if (st === 'processing') line = it.cancelling ? 'Stopping…' : (j.message || STAGE_TEXT[it.stage] || 'Working');
    else if (st === 'done' && isMulti(it)) {
      const ok = it.runs.filter((r) => r.stage === 'done').length;
      const bad = it.runs.length - ok;
      line = `Transcribed with ${bad ? `${ok} of ${it.runs.length}` : it.runs.length} models${bad ? ` · ${bad} failed` : ''}${isNum(j.audio_seconds) ? ` · ${fmt(j.audio_seconds)}` : ''}`;
    } else if (st === 'done') {
      const n = it.segments.length;
      line = !n ? `Done · no speech found${isNum(j.audio_seconds) ? ` in ${fmt(j.audio_seconds)}` : ''}` : `Transcribed · ${n} segment${n === 1 ? '' : 's'}${isNum(j.audio_seconds) ? ` · ${fmt(j.audio_seconds)}` : ''}`;
    } else if (st === 'error') line = `Failed · ${it.shortError || it.error}`;
    else if (st === 'cancelled') line = 'Stopped';
    el.state.textContent = line ? ` · ${line}` : '';

    el.cancel.hidden = !active;
    el.cancel.disabled = it.cancelling;
    el.cancel.textContent = it.cancelling ? 'Stopping…' : 'Stop';
    el.cancel.setAttribute('aria-label', `Stop ${it.name}`);
    el.retry.hidden = !retryable(it) || it.expanded;
    el.remove.hidden = active;
    el.remove.setAttribute('aria-label', st === 'pending' ? `Remove ${it.name} from the queue` : `Remove ${it.name} from the list`);
    el.toggle.hidden = st === 'pending';
    if (st === 'done' && !el.check.firstChild) el.check.innerHTML = successCheck(22);
    if (st !== 'done' && el.check.firstChild) el.check.innerHTML = '';

    // Media chips (from the probe) and the converted file
    const chips = mediaChips(j.media, it);
    const conv = j.converted;
    const chipKey = chips.join('|') + (conv ? `|c${conv.size}` : '');
    if (chipKey !== el.chips.dataset.key) {
      el.chips.dataset.key = chipKey;
      el.chips.innerHTML = chips.map((c, i) => `<span class="up-chip${i === 0 ? ' is-kind' : ''}">${esc(c)}</span>`).join('')
        + (conv ? `<span class="up-chip is-converted">${icon('convert', 13)}${esc(`${Math.round((conv.sample_rate || 16000) / 1000)} kHz ${conv.channels === 1 || conv.channels == null ? 'mono' : `${conv.channels} ch`} WAV${isNum(conv.size) ? ` · ${fmtBytes(conv.size)}` : ''}`)}</span>` : '');
    }
    el.chips.hidden = !chipKey;

    // Stepper
    STEPS.forEach((s, i) => {
      let state = 'pending';
      if (st === 'done') state = 'done';
      else if (st === 'error' || st === 'cancelled') state = i < it.failedStep ? 'done' : i === it.failedStep ? (st === 'error' ? 'failed' : 'cancelled') : 'pending';
      else if (st === 'uploading' || st === 'processing') state = i < it.step ? 'done' : i === it.step ? (i === S_QUEUE ? 'waiting' : 'active') : 'pending';
      const li = el.steps[i];
      if (it.stepStates[i] !== state) {
        it.stepStates[i] = state;
        li.dataset.state = state;
        const ic = li.querySelector('.up-step-icon');
        ic.innerHTML = state === 'done' ? successCheck(18) : state === 'failed' ? icon('x', 16) : state === 'waiting' ? icon('clock', 16) : icon(s.icon, 16);
        li.setAttribute('aria-current', state === 'active' || state === 'waiting' ? 'step' : 'false');
      }
      const p = state === 'active' ? stepPct(it, i) : null;
      const label = state === 'active' ? (p != null ? `${Math.floor(p)}%` : 'Working') : state === 'waiting' ? queueLabel(j)
        : state === 'done' ? (i === STEPS.length - 1 ? '' : 'Done') : state === 'failed' ? 'Failed' : state === 'cancelled' ? 'Stopped' : '';
      const pctEl = li.querySelector('.up-step-pct');
      if (pctEl.textContent !== label) pctEl.textContent = label;
    });

    // Progress block
    el.progress.hidden = !active;
    if (active) {
      const pct = overallPct(it);
      const n = Math.floor(pct);
      el.pct.textContent = String(n);
      el.barFill.style.width = `${pct.toFixed(1)}%`;
      el.bar.setAttribute('aria-valuenow', String(n));
      el.bar.setAttribute('aria-valuetext', `${n}% · ${line}`);
      paintVisual(it);
      updateVisual(it);
      paintMeta(it);
      paintQueueBox(it);
    }
    paintLog(it);

    // Error / cancelled
    if (st === 'error' || st === 'cancelled') {
      const r0 = it.runs[0];
      const runFail = st === 'error' && it.hasRuns && it.runs.every((r) => r.stage === 'error' || r.stage === 'cancelled') && it.runs.some((r) => r.stage === 'error');
      const restart = Boolean(it.jobId && j.can_restart);
      const again = restart ? `<button type="button" class="btn btn-primary btn-sm" data-act="restart"${it.restarting ? ' disabled' : ''}>${it.restarting ? '<span class="spinner-sm" aria-hidden="true"></span>' : icon('refresh', 15)}Run again</button>` : '';
      const upload = (label, primary) => (retryable(it) && it.file ? `<button type="button" class="btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="retry">${icon('upload', 15)}${label}</button>` : '');
      const key = [st, it.errorCode, it.error, hasText(it), runFail, restart, it.restarting, isMulti(it),
        runFail && !isMulti(it) ? [r0.key, r0.errorCode, r0.error, r0.retryAt, canRetryRun(it, r0), it.busy ? it.busy.act : '', it.errOpen && it.errOpen[0]].join('/') : ''].join('|');
      if (el.error.dataset.key !== key) {
        el.error.dataset.key = key;
        el.error.dataset.tone = st === 'error' ? 'danger' : 'muted';
        el.error.classList.toggle('up-fail', runFail && !isMulti(it));
        if (runFail && !isMulti(it)) {
          // One model that failed while transcribing: its reason, and run it (or another model) again on the kept audio
          el.error.innerHTML = `<span class="up-fail-icon">${icon('alert', 18)}</span>
            <div class="up-fail-body"><div class="up-fail-head"><span class="up-fail-model">${esc(modelName(r0.key))}</span>${failHead(r0)}</div>${failText(it, 0)}</div>
            ${canRetryRun(it, r0) ? `<div class="up-run-actions">${retryActions(it, 0)}</div>` : again || upload('Retry')}`;
          fitFailText(el.error);
        } else if (runFail) {
          el.error.innerHTML = `
            <span class="up-error-icon">${icon('alert', 20)}</span>
            <div class="up-error-text"><strong>None of the models could transcribe this file</strong><p>Each reason is shown above. Retry a model, or try another one in its place.</p></div>`;
        } else if (st === 'error') {
          el.error.innerHTML = `
            <span class="up-error-icon">${icon('alert', 20)}</span>
            <div class="up-error-text">
              <strong>${esc(it.error)}</strong>
              <p>${esc(HINTS[it.errorCode] || HINTS.internal)}</p>
            </div>
            <div class="up-error-actions">${again}${upload(restart ? 'Upload again' : 'Retry', false)}</div>`;
        } else {
          el.error.innerHTML = `
            <span class="up-error-icon">${icon('x', 18)}</span>
            <div class="up-error-text"><strong>Stopped</strong><p>${hasText(it) ? 'The text transcribed so far is kept below.' : 'Nothing more is done with this file.'} ${restart ? 'Run it again with the copy the server kept, or upload it again.' : 'Retry to start it again.'}</p></div>
            <div class="up-error-actions">${again}${upload(restart ? 'Upload again' : 'Retry', false)}</div>`;
        }
      }
      el.error.hidden = false;
    } else el.error.hidden = true;

    // Per-model list (several models only)
    paintRuns(it);

    // Results (player + transcript) once the server has the file
    const anyText = hasText(it);
    const showResults = st === 'processing' || st === 'done' || ((st === 'error' || st === 'cancelled') && anyText);
    if (showResults && el.results.hidden) { el.results.hidden = false; ensurePlayer(it); }
    if (!showResults) el.results.hidden = true;
    paintMultiResults(it);
    paintTranscriptState(it);
    el.exports.hidden = !(st === 'done' && anyText) && !((st === 'error' || st === 'cancelled') && anyText);
    paintWave(it);
    paintTextView(it);
    if (it.runs.some((r) => r.retryAt)) ensureTicker();
    if (conv && conv.url) { el.wav.hidden = false; el.wav.href = conv.url; el.wav.setAttribute('download', `${stemOf(it.name)}-16k.wav`); }
    else el.wav.hidden = true;
  }

  // The animation above the percent: what the current step is doing
  function paintVisual(it) {
    let key = 'upload';
    if (it.status === 'processing') key = it.stage === 'queued' ? 'queued' : it.stage === 'probing' ? 'probe' : it.step === S_CONVERT ? 'convert' : it.step === S_DETECT ? 'detect' : 'transcribe';
    if (key === it.visualKey) return;
    it.visualKey = key;
    const info = typeInfo(it.name, it.type, it.kind === 'other' ? null : it.kind);
    const ext = (info.ext || info.label).toUpperCase().slice(0, 5);
    const bars = (n) => '<i></i>'.repeat(n);
    let html;
    if (key === 'upload') {
      html = `<div class="up-vis up-vis-upload"><span class="up-vis-tile">${icon('upload', 26)}</span></div>`;
    } else if (key === 'queued') {
      // Files ahead slide forward; this one waits at the back of the line
      html = `<div class="up-vis up-vis-queue"><span class="up-qtrack">${'<i></i>'.repeat(4)}</span><span class="up-qme">${icon(info.icon, 18)}</span></div>`;
    } else if (key === 'probe') {
      html = `<div class="up-vis up-vis-probe"><span class="up-vis-tile">${icon(info.icon, 24)}<span class="up-probe-line"></span></span><small>Reading the file</small></div>`;
    } else if (key === 'convert') {
      html = `
        <div class="up-vis up-vis-convert">
          <span class="up-conv-src" data-tone="${info.tone}">${icon(info.icon, 18)}<b>${esc(ext)}</b></span>
          <span class="up-conv-flow">${bars(4)}</span>
          <span class="up-conv-dst"><span class="up-wave">${bars(9)}</span><small>16 kHz mono WAV</small></span>
        </div>`;
    } else if (key === 'detect') {
      html = `<div class="up-vis up-vis-detect"><span class="up-wave is-wide">${SPEECH.map((v) => `<i${v ? ' class="is-sp"' : ''}></i>`).join('')}</span><span class="up-scan"></span><small>Finding speech</small></div>`;
    } else {
      html = `<div class="up-vis up-vis-transcribe"><span class="up-eq is-big">${bars(7)}</span><span class="up-lines"><i></i><i></i><i></i></span></div>`;
    }
    it.el.visual.innerHTML = html;
  }

  function reassureFor(it) {
    if (it.status === 'uploading') return REASSURE.upload;
    return REASSURE[it.stage] || REASSURE.transcribing;
  }

  function paintMeta(it) {
    const el = it.el;
    const j = it.job || {};
    let meta = '';
    if (it.status === 'uploading') {
      if (it.uploadPct >= 99.5) meta = `${fmtBytes(it.size)} sent`;
      else if (it.speed > 0) meta = `${fmtBytes(it.loaded)} of ${fmtBytes(it.size)} · ↑ ${fmtBytes(it.speed)}/s${it.eta > 0 ? ` · ${etaText(it.eta)}` : ''}`;
      else meta = 'Starting the upload…';
    } else {
      meta = j.message || STAGE_TEXT[it.stage] || 'Working';
      if (isNum(j.eta) && j.eta > 0) meta += ` · about ${etaText(j.eta)}`;
    }
    if (el.meta.textContent !== meta) el.meta.textContent = meta;
    const detail = it.status === 'processing' ? detailText(it) : '';
    if (el.detail.textContent !== detail) el.detail.textContent = detail;
    el.detail.hidden = !detail;

    const on = stalled(it);
    if (on && !it.stallSince) it.stallSince = Date.now();
    if (!on) it.stallSince = 0;
    el.reassure.classList.toggle('is-on', on);
    if (on) {
      const list = reassureFor(it);
      // First change comes quickly, then every 1.8 s (telecloud useRotatingText)
      const t = Date.now() - it.stallSince;
      const idx = t < 500 ? 0 : (1 + Math.floor((t - 500) / 1800)) % list.length;
      const text = list[idx];
      if (el.reassureText.textContent !== text) {
        el.reassureText.textContent = text;
        el.reassure.classList.remove('is-swap');
        void el.reassure.offsetWidth; // restart the fade
        el.reassure.classList.add('is-swap');
      }
    }
  }

  // One timer repaints what moves by itself: rotating text, stall detection, the recording clock
  function ensureTicker() {
    if (ticker) return;
    ticker = setInterval(() => {
      const act = items.filter((it) => it.status === 'uploading' || it.status === 'processing');
      act.forEach((it) => paintMeta(it));
      if (rec.state === 'recording') paintRecording();
      // "Resets in 21 h 40 min" counts down on its own, also on finished cards
      const resets = root ? root.querySelectorAll('.up-reset[data-at]') : [];
      resets.forEach((n) => { const t = resetsIn(n.dataset.at); if (n.textContent !== t) n.textContent = t; });
      if (!act.length && rec.state === 'idle' && !running && !resets.length) { clearInterval(ticker); ticker = 0; }
    }, 300);
  }

  // ── Results: player + live transcript ──
  function resetResults(it) {
    if (!it.el) return;
    it.el.transcript.innerHTML = '';
    it.el.transcript.classList.remove('is-mixed');
    it.el.stats.hidden = true;
    it.el.stats.innerHTML = '';
    it.el.cmpBody.innerHTML = '';
    it.cmp = { rows: [], times: [], diff: 0 };
    it.chunks = null;
    it.revealAt = 0;
    it.wave = null;
    it.peaksBusy = false;

    it.waveLive = -1;
    it.docSel = 0;
    it.el.waveBox.hidden = true;
    it.el.waveRegions.innerHTML = '';
    it.el.miniChunks.innerHTML = '';
    it.curSeg = -1;
  }

  function canPlay(tag, mime) {
    if (!mime) return 'maybe';
    try { return document.createElement(tag).canPlayType(mime) ? 'maybe' : 'no'; } catch (e) { return 'maybe'; }
  }

  function ensurePlayer(it) {
    if (it.player) return;
    const conv = it.job && it.job.converted;
    const tag = it.kind === 'video' ? 'video' : 'audio';
    if (it.file && it.kind !== 'other' && canPlay(tag, it.type) !== 'no') {
      if (!it.objectUrl) it.objectUrl = URL.createObjectURL(it.file);
      mountPlayer(it, tag, it.objectUrl, false);
    } else if (conv && conv.url) mountPlayer(it, 'audio', conv.url, true);
    else {
      it.wantFallback = true;
      it.el.player.innerHTML = `<div class="up-player-wait">${icon('audio', 18)}<span>The player appears once the audio is converted</span></div>`;
    }
  }

  function mountPlayer(it, tag, src, converted) {
    const wrap = it.el.player;
    wrap.innerHTML = '';
    wrap.dataset.kind = tag;
    const m = document.createElement(tag);
    m.controls = true;
    m.preload = 'metadata';
    if (tag === 'video') m.playsInline = true;
    m.src = src;
    m.className = 'up-media';
    m.setAttribute('aria-label', `${converted ? 'Converted audio' : 'Preview'} of ${it.name}`);
    it.player = m;
    it.playerSrc = converted ? 'converted' : 'original';
    m.addEventListener('error', () => {
      // The browser can't play this format: the converted 16 kHz WAV always works
      if (it.playerSrc !== 'original') return;
      it.player = null;
      const conv = it.job && it.job.converted;
      if (conv && conv.url) mountPlayer(it, 'audio', conv.url, true);
      else {
        it.wantFallback = true;
        wrap.innerHTML = `<div class="up-player-wait">${icon('audio', 18)}<span>This browser can't play the original. The converted audio appears here soon.</span></div>`;
      }
    });
    m.addEventListener('timeupdate', () => highlight(it));
    m.addEventListener('seeked', () => { highlight(it, true); paintPlayhead(it); revealPlayhead(it); });
    m.addEventListener('play', () => followPlayback(it));
    wrap.appendChild(m);
    if (converted) {
      const note = document.createElement('p');
      note.className = 'up-player-note';
      note.textContent = it.file ? 'Playing the converted 16 kHz mono audio (the browser can\'t play the original format).'
        : 'Playing the converted 16 kHz mono audio the server made from this file.';
      wrap.appendChild(note);
    }
    it.el.results.classList.toggle('has-video', tag === 'video');
  }

  function onConverted(it) {
    if (it.wantFallback && !it.player) {
      it.wantFallback = false;
      const conv = it.job.converted;
      mountPlayer(it, 'audio', conv.url, true);
    }
  }

  function segRow(seg, i, still) {
    const km = seg.lang === 'km' || KHMER.test(seg.text);
    const row = document.createElement('div');
    row.className = still ? 'up-seg is-still' : 'up-seg';
    row.dataset.i = String(i);
    row.innerHTML = `<button type="button" class="up-ts" data-t="${seg.start}" aria-label="Play from ${fmt(seg.start)}">${fmt(seg.start)}</button>`
      + `<p class="up-seg-text${km ? ' km' : ''}"${km ? ' lang="km"' : seg.lang === 'en' ? ' lang="en"' : ''}>${esc(seg.text) || '<span class="up-muted">(no words)</span>'}</p>`
      + `<span class="up-lang">${esc(seg.lang.toUpperCase())}</span>`;
    return row;
  }

  // New segments of one run: into its transcript (when that run is the one shown) and into the comparison table
  function addSegments(it, run, segs) {
    const box = it.el.transcript;
    const shown = run === shownRun(it);
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    const cmpBox = it.el.cmp;
    // The table follows while its last row is in view (rows can be tall, so "at the very bottom" is not required)
    const lastRow = it.cmp.rows[it.cmp.rows.length - 1];
    const cmpNear = !lastRow || lastRow.offsetTop < cmpBox.scrollTop + cmpBox.clientHeight + 8;
    const frag = document.createDocumentFragment();
    const k = it.runs.indexOf(run);
    segs.forEach((s) => {
      if (!s) return;
      const seg = { start: Number(s.start) || 0, end: Number(s.end) || Number(s.start) || 0, text: String(s.text || '').trim(), lang: s.lang ? String(s.lang) : '' };
      const i = run.segments.length;
      run.segments.push(seg);
      if (seg.lang) run.langs.add(seg.lang);
      if (chunkMode(it) && i < it.chunks.length) {
        // The row is already there: its final text settles in, one row after another
        const step = segs.length > 12 ? Math.max(30, 1500 / segs.length) : 150;
        scheduleReveal(it, () => {
          if (it.runs[k] !== run) return; // retried meanwhile
          if (run === shownRun(it)) {
            const row = it.el.transcript.querySelector(`.up-seg[data-i="${i}"]`);
            if (row) { fillRow(it, row, seg, true); keepRowInView(it, it.el.transcript, row, 0); }
            it.el.transcript.classList.toggle('is-mixed', run.langs.size > 1);
          }
          if (isMulti(it)) {
            cmpCell(it, k, i, seg, true);
            keepRowInView(it, it.el.cmp, it.cmp.rows[i], it.el.cmpHead.offsetHeight || 0);
          }
        }, step);
        return;
      }
      if (shown) frag.appendChild(segRow(seg, i, false));
      if (isMulti(it)) cmpCell(it, k, i, seg);
    });
    // Follow the text as it arrives, unless the user scrolled up or is listening
    const follow = !(it.player && !it.player.paused) && Date.now() - it.userScrollAt > 3000;
    if (shown) {
      box.insertBefore(frag, box.querySelector('.up-seg-skel'));
      box.classList.toggle('is-mixed', run.langs.size > 1);
      if (nearBottom && follow) box.scrollTop = box.scrollHeight;
    }
    if (isMulti(it) && cmpNear && follow && !cmpBox.hidden) {
      // Bring the newest row into view, but never past its first line (one model may write a very long chunk)
      const row = it.cmp.rows[it.cmp.rows.length - 1];
      const head = it.el.cmpHead.offsetHeight || 0;
      if (row) {
        const skel = cmpBox.querySelector('.up-cmp-skelrow');
        const bottom = row.offsetTop + row.offsetHeight + (skel ? skel.offsetHeight : 0);
        const target = Math.min(bottom - cmpBox.clientHeight + 4, row.offsetTop - head - 4);
        if (target > cmpBox.scrollTop) cmpBox.scrollTop = target;
      }
    }
  }

  // The transcript box shows one run: rebuilt when the user picks another model
  function renderTranscript(it) {
    const box = it.el.transcript;
    const run = shownRun(it);
    box.querySelectorAll('.up-seg, .up-seg-empty, .up-seg-skel').forEach((n) => n.remove());
    it.curSeg = -1;
    if (!run) return;
    if (chunkMode(it)) {
      buildSlots(it, false);
      paintSlots(it);
    } else {
      const frag = document.createDocumentFragment();
      run.segments.forEach((seg, i) => frag.appendChild(segRow(seg, i, true)));
      box.appendChild(frag);
    }
    box.classList.toggle('is-mixed', run.langs.size > 1);
    box.scrollTop = 0;
    paintTranscriptState(it);
    highlight(it, true);
  }

  function paintTranscriptState(it) {
    const box = it.el.transcript;
    const st = it.status;
    const multi = isMulti(it);
    const run = shownRun(it) || { segments: it.segments, langs: it.langs, stage: st };
    const n = run.segments.length;
    let count = n ? `${n} segment${n === 1 ? '' : 's'}${run.langs.size > 1 ? ` · ${Array.from(run.langs).map((l) => l.toUpperCase()).join(' + ')}` : ''}` : '';
    if (multi && it.view === 'cmp') {
      const rows = it.cmp.rows.length;
      count = rows ? `${rows} row${rows === 1 ? '' : 's'}${it.cmp.diff ? ` · <span class="up-diff-key">${it.cmp.diff} differ</span>` : ''}` : '';
    }
    if (it.el.segCount.innerHTML !== count) it.el.segCount.innerHTML = count;
    if (multi && runFinished(run) && run.stage !== 'done' && !n) {
      // A model that failed (or was stopped) before writing anything: say so in its tab
      box.querySelectorAll('.up-seg-skel').forEach((x) => x.remove());
      let msg = box.querySelector('.up-seg-empty');
      const key = `${run.stage}|${run.error}`;
      if (!msg || msg.dataset.key !== key) {
        if (msg) msg.remove();
        msg = document.createElement('p');
        msg.className = `up-seg-empty${run.stage === 'error' ? ' is-error' : ''}`;
        msg.dataset.key = key;
        msg.innerHTML = run.stage === 'error'
          ? `<strong>${esc(modelName(run.key))} failed</strong><span>${esc(run.error || 'Something went wrong while transcribing')}</span>`
          : `<strong>${esc(modelName(run.key))} was stopped</strong><span>It had not written any text yet.</span>`;
        box.appendChild(msg);
      }
      return;
    }
    // With the chunks known every row is already there ("In line"), so no skeleton lines
    const waiting = (multi ? st === 'processing' && !runFinished(run) : st === 'processing') && !chunkMode(it);
    if (chunkMode(it) && st === 'processing' && !(multi && it.view === 'cmp')) {
      const c = `${n} of ${it.chunks.length} row${it.chunks.length === 1 ? '' : 's'}`;
      if (it.el.segCount.textContent !== c) it.el.segCount.textContent = c;
    }
    let skel = box.querySelector('.up-seg-skel');
    if (waiting) {
      const lines = n ? 1 : 3;
      if (!skel || Number(skel.dataset.lines) !== lines) {
        if (skel) skel.remove();
        skel = document.createElement('div');
        skel.className = 'up-seg-skel';
        skel.dataset.lines = String(lines);
        skel.setAttribute('aria-hidden', 'true');
        skel.innerHTML = Array.from({ length: lines }, (_, k) => `<div class="up-seg-skel-row"><span class="skeleton" style="width:38px"></span><span class="skeleton" style="width:${[86, 64, 74][k]}%"></span></div>`).join('');
        box.appendChild(skel);
      }
      let label = n ? '' : (it.step >= S_TRANSCRIBE ? 'The first sentences are on their way…' : 'Text appears here as soon as the model starts.');
      if (multi && !n && it.step >= S_TRANSCRIBE && (run.stage === 'waiting' || run.stage === 'loading')) label = run.message || `${modelName(run.key)} starts after the other models`;
      skel.dataset.label = label;
    } else if (skel) skel.remove();
    let empty = box.querySelector('.up-seg-empty');
    if (empty && empty.dataset.key) { empty.remove(); empty = null; }
    if (st === 'done' && !n) {
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'up-seg-empty';
        const msg = it.job && it.job.message && /speech/i.test(it.job.message) ? it.job.message : 'No speech was found in this file';
        empty.innerHTML = `<strong>${esc(msg.replace(/\.?$/, '.'))}</strong><span>It may be music, silence or noise only. Try a file where someone is speaking.</span>`;
        box.appendChild(empty);
      }
    } else if (empty) empty.remove();
  }

  function seek(it, t) {
    const p = it.player;
    if (!p) return;
    try {
      p.currentTime = t;
      const pr = p.play();
      if (pr && pr.catch) pr.catch(() => { /* autoplay blocked: the seek still happened */ });
    } catch (e) { /* not seekable yet */ }
  }

  function highlight(it, force) {
    const p = it.player;
    if (!p) return;
    const t = p.currentTime;
    // Nothing is "current" before the player has started (the first row would light up at 0:00)
    if (p.paused && t === 0) { if (it.curSeg !== -1 || force) clearCurrent(it); paintPlayhead(it); return; }
    // Several models decode the same windows, so one index points at the same moment in every view
    const segs = chunkMode(it) ? it.chunks : isMulti(it) ? it.cmp.times : it.segments;
    let idx = -1;
    for (let i = 0; i < segs.length; i += 1) {
      if (!segs[i]) continue;
      if (segs[i].start <= t + 0.05) { if (t < segs[i].end + 0.25 || (segs[i + 1] && t < segs[i + 1].start)) idx = i; }
      else break;
    }
    if (idx === it.curSeg && !force) return;
    it.curSeg = idx;
    paintPlayhead(it);
    const box = it.el.transcript;
    const old = box.querySelector('.up-seg.is-current');
    if (old) old.classList.remove('is-current');
    const oldRow = it.el.cmpBody.querySelector('tr.is-current');
    if (oldRow) oldRow.classList.remove('is-current');
    it.el.plain.querySelectorAll('.up-doc-seg.is-current').forEach((x) => x.classList.remove('is-current'));
    if (idx < 0) return;
    const ds = it.el.plain.querySelector(`.up-doc-seg[data-i="${idx}"]`);
    if (ds) ds.classList.add('is-current');
    const tr = isMulti(it) ? it.cmp.rows[idx] : null;
    if (tr) tr.classList.add('is-current');
    const row = box.querySelector(`.up-seg[data-i="${idx}"]`);
    if (row) row.classList.add('is-current');
    // Keep the current sentence in view inside its box (never scroll the page)
    if (Date.now() - it.userScrollAt < 3000) return;
    const keepInView = (scroller, el, headH) => {
      const top = el.offsetTop - headH, bottom = el.offsetTop + el.offsetHeight;
      if (top < scroller.scrollTop + 8 || bottom > scroller.scrollTop + scroller.clientHeight - 8) {
        scroller.scrollTo({ top: Math.max(0, top - (scroller.clientHeight - headH) / 3), behavior: reduceMotion() ? 'auto' : 'smooth' });
      }
    };
    if (row && !box.hidden) keepInView(box, row, 0);
    if (tr && !it.el.cmp.hidden) keepInView(it.el.cmp, tr, it.el.cmpHead.offsetHeight || 0);
  }

  function clearCurrent(it) {
    it.curSeg = -1;
    const a = it.el.transcript.querySelector('.up-seg.is-current');
    if (a) a.classList.remove('is-current');
    const b = it.el.cmpBody.querySelector('tr.is-current');
    if (b) b.classList.remove('is-current');
    it.el.plain.querySelectorAll('.up-doc-seg.is-current').forEach((x) => x.classList.remove('is-current'));
  }

  function renderStats(it) {
    const j = it.job || {};
    const took = isNum(j.elapsed) ? j.elapsed : (Date.now() - (it.startedAt || Date.now())) / 1000;
    const audio = isNum(j.audio_seconds) ? j.audio_seconds : null;
    const stats = [];
    if (audio != null) stats.push(['Audio', fmt(audio)]);
    if (isNum(j.speech_seconds)) stats.push(['Speech', fmt(j.speech_seconds)]);
    if (isNum(j.windows)) stats.push(['Chunks', String(j.windows)]);
    stats.push(['Took', fmt(took)]);
    if (audio && took > 0) stats.push(['Speed', `${(audio / took).toFixed(1)}× real time`]);
    it.el.stats.innerHTML = stats.map(([k, v]) => `<div class="up-stat"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('');
    it.el.stats.hidden = false;
  }

  function exportAs(it, kind) {
    const multi = isMulti(it);
    const run = shownRun(it);
    const segs = multi && run ? run.segments : it.segments;
    // Several models: files carry the model name ("talk.fine-tuned.srt"); one model keeps the plain name
    const stem = multi && run ? `${stemOf(it.name)}.${slugOf(modelName(run.key))}` : stemOf(it.name);
    if (kind === 'table' || kind === 'csv') { exportTable(it, kind); return; }
    if (kind === 'line') { copyPlain(it, multi && run ? it.runs.indexOf(run) : 0); return; }
    if (kind === 'copy') {
      copyText(segs.map((s) => s.text).join('\n'), multi && run ? `${modelName(run.key)} transcript copied` : 'Transcript copied');
    } else if (kind === 'txt') {
      download(`${stem}.txt`, segs.map((s) => `[${fmt(s.start)}] ${s.text}`).join('\n') + '\n');
    } else if (kind === 'srt') {
      download(`${stem}.srt`, segs.map((s, i) => `${i + 1}\n${srtTime(s.start, ',')} --> ${srtTime(s.end, ',')}\n${s.text}\n`).join('\n'), 'application/x-subrip;charset=utf-8');
    } else if (kind === 'vtt') {
      download(`${stem}.vtt`, `WEBVTT\n\n${segs.map((s) => `${srtTime(s.start, '.')} --> ${srtTime(s.end, '.')}\n${s.text}\n`).join('\n')}`, 'text/vtt;charset=utf-8');
    }
  }

  function copyText(text, okMsg) {
    const done = () => toast(okMsg, 'success');
    const fail = () => toast("Couldn't copy. Select the text and copy it instead.", 'error');
    if (app().copy) { Promise.resolve(app().copy(text)).then((ok) => (ok === false ? fail() : done()), fail); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => (fallbackCopy(text) ? done() : fail()));
    else if (fallbackCopy(text)) done();
    else fail();
  }

  // The comparison: one row per window, the time and one column per model (tab-separated to paste, or a .csv file)
  function exportTable(it, kind) {
    const names = it.runs.map((r) => modelName(r.key));
    const rows = it.cmp.times.map((t, i) => ({ t, texts: it.runs.map((r) => (r.segments[i] ? r.segments[i].text : '')) }));
    if (kind === 'table') {
      const clean = (x) => String(x).replace(/[\t\r\n]+/g, ' ');
      const text = [['Time'].concat(names).map(clean).join('\t')]
        .concat(rows.map((r) => [fmt(r.t ? r.t.start : 0)].concat(r.texts).map(clean).join('\t'))).join('\n');
      copyText(text, 'Comparison table copied');
      return;
    }
    const q = (x) => `"${String(x).replace(/"/g, '""')}"`;
    const lines = [['time', 'start', 'end'].concat(names).map(q).join(',')]
      .concat(rows.map((r) => [fmt(r.t ? r.t.start : 0), r.t ? r.t.start.toFixed(2) : '', r.t ? r.t.end.toFixed(2) : ''].concat(r.texts).map(q).join(',')));
    // The byte-order mark makes spreadsheet apps read the Khmer text as UTF-8
    download(`${stemOf(it.name)}-comparison.csv`, `\ufeff${lines.join('\r\n')}\r\n`, 'text/csv;charset=utf-8');
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  // ── Several models: per-model list, side-by-side table, one tab per model ──
  const RUN_CHIP = {
    waiting: () => `${icon('clock', 13)}Waiting`,
    loading: () => '<span class="spinner-sm" aria-hidden="true"></span>Loading',
    transcribing: () => '<span class="up-run-live" aria-hidden="true"></span>Transcribing',
    done: () => `${successCheck(14)}Done`,
    error: () => `${icon('x', 13)}Failed`,
    cancelled: () => 'Stopped',
  };

  // (Re)builds every per-model piece of a card for its runs; with one run they are all hidden (the old look)
  function buildRunsUI(it) {
    const el = it.el;
    if (!el) return;
    const multi = isMulti(it);
    el.card.classList.toggle('is-multi', multi);
    el.results.classList.toggle('is-multi', multi);
    el.runs.innerHTML = '';
    el.tabs.innerHTML = '';
    el.cmpHead.innerHTML = '';
    el.cmpBody.innerHTML = '';
    el.expSelect.innerHTML = '';
    it.cmp = { rows: [], times: [], diff: 0 };
    el.view.hidden = !multi;
    el.expModel.hidden = !multi;
    el.expCmp.hidden = !multi;
    el.transcriptHead.textContent = multi ? 'Transcripts' : 'Transcript';
    el.runs.hidden = true;
    if (multi) {
      // Rows are filled by paintRuns (their content depends on the stage)
      el.runs.innerHTML = it.runs.map((r, k) => `<li class="up-run" data-k="${k}" style="--i:${k}"></li>`).join('');
      el.cmpTable.style.setProperty('--n', String(it.runs.length));
      el.cmpHead.innerHTML = '<th scope="col" class="up-cmp-time">Time</th>' + it.runs.map((r, k) => `
        <th scope="col" data-k="${k}">
          <span class="up-cmp-h"><span class="up-micon" data-micon="${k}" data-size="14">${icon(modelIcon(r.key), 14)}</span><span class="up-cmp-name" data-mname="${k}">${esc(modelName(r.key))}</span></span>
          <span class="up-cmp-st"></span>
        </th>`).join('');
      el.tabs.innerHTML = it.runs.map((r, k) => `
        <button type="button" role="tab" class="up-tab" id="up-tab-${it.id}-${k}" aria-controls="up-tp-${it.id}" aria-selected="${k === it.sel}" tabindex="${k === it.sel ? 0 : -1}" data-k="${k}">
          <span class="up-micon" data-micon="${k}" data-size="14">${icon(modelIcon(r.key), 14)}</span><span data-mname="${k}">${esc(modelName(r.key))}</span><span class="up-tab-st"></span>
        </button>`).join('');
      el.expSelect.innerHTML = it.runs.map((r, k) => `<option value="${k}" data-mname="${k}">${esc(modelName(r.key))}</option>`).join('');
      el.expSelect.value = String(it.sel);
    }
    if (multi && chunkMode(it)) buildCmpRows(it, false);
    setView(it, multi ? it.view : 'one');
  }

  // Model names can arrive after the card was built (App.info loads in the background)
  function paintRunNames(it) {
    if (!it.el) return;
    it.el.card.querySelectorAll('[data-mname]').forEach((n) => {
      const r = it.runs[Number(n.dataset.mname)];
      if (r) n.textContent = modelName(r.key);
    });
    it.el.card.querySelectorAll('[data-micon]').forEach((n) => {
      const r = it.runs[Number(n.dataset.micon)];
      if (r && n.dataset.key !== r.key) { n.dataset.key = r.key; n.innerHTML = icon(modelIcon(r.key), Number(n.dataset.size) || 14); }
    });
    it.runs.forEach((r, k) => { const li = it.el.runs.children[k]; if (li) li.dataset.sig = ''; });
  }

  function setView(it, v, focus) {
    const el = it.el;
    const multi = isMulti(it);
    it.view = v === 'one' ? 'one' : 'cmp';
    el.view.querySelectorAll('[role=radio]').forEach((b) => {
      const on = b.dataset.view === it.view;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    el.cmp.hidden = !multi || it.view !== 'cmp';
    el.tabs.hidden = !multi || it.view !== 'one';
    el.transcript.hidden = multi && it.view === 'cmp';
    if (multi && it.view === 'one') {
      el.transcript.setAttribute('role', 'tabpanel');
      el.transcript.setAttribute('aria-labelledby', `up-tab-${it.id}-${it.sel}`);
      el.transcript.removeAttribute('aria-label');
    } else {
      el.transcript.removeAttribute('role');
      el.transcript.removeAttribute('aria-labelledby');
      el.transcript.setAttribute('aria-label', `Transcript of ${it.name}`);
    }
    paintTranscriptState(it);
    highlight(it, true);
  }

  function selectRun(it, k, focus) {
    if (!it.runs[k]) return;
    const el = it.el;
    const changed = it.sel !== k;
    it.sel = k;
    el.tabs.querySelectorAll('[role=tab]').forEach((b) => {
      const on = Number(b.dataset.k) === k;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    el.expSelect.value = String(k);
    if (el.transcript.getAttribute('role') === 'tabpanel') el.transcript.setAttribute('aria-labelledby', `up-tab-${it.id}-${k}`);
    if (changed) renderTranscript(it);
  }

  function bindMulti(it) {
    const el = it.el;
    el.view.addEventListener('click', (e) => { const b = e.target.closest('[role=radio]'); if (b) setView(it, b.dataset.view); });
    el.view.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      setView(it, it.view === 'cmp' ? 'one' : 'cmp', true);
    });
    el.tabs.addEventListener('click', (e) => { const b = e.target.closest('[role=tab]'); if (b) { it.userPicked = true; selectRun(it, Number(b.dataset.k)); } });
    el.tabs.addEventListener('keydown', (e) => {
      const n = it.runs.length;
      let k = -1;
      if (e.key === 'ArrowRight') k = (it.sel + 1) % n;
      else if (e.key === 'ArrowLeft') k = (it.sel - 1 + n) % n;
      else if (e.key === 'Home') k = 0;
      else if (e.key === 'End') k = n - 1;
      if (k < 0) return;
      e.preventDefault();
      it.userPicked = true;
      selectRun(it, k, true);
    });
    el.expSelect.addEventListener('change', () => { it.userPicked = true; selectRun(it, Number(el.expSelect.value) || 0); });
  }

  // An older server answered without `runs`: only the primary model ran, so the card becomes a one-model card
  function collapseRuns(it) {
    it.runs = [it.runs[0]];
    it.segments = it.runs[0].segments;
    it.langs = it.runs[0].langs;
    it.sel = 0;
    buildRunsUI(it);
  }

  // Runs are matched by position: a retried run keeps its index even when another model takes its place
  function applyRuns(it, jruns, topStage, metaOnly) {
    let renamed = false;
    (Array.isArray(jruns) ? jruns : []).forEach((jr, idx) => {
      const r = it.runs[idx];
      if (!jr || !r) return;
      if (jr.model && r.key !== String(jr.model)) { r.key = String(jr.model); renamed = true; }
      const before = r.stage;
      if (jr.stage) r.stage = String(jr.stage);
      r.message = jr.message ? String(jr.message) : '';
      // Progress never steps back within a stage (a run that starts loading again begins from its own value)
      if (isNum(jr.progress)) r.progress = r.stage === before ? Math.max(r.progress, clamp01(jr.progress)) : clamp01(jr.progress);
      r.eta = isNum(jr.eta) ? jr.eta : null;
      if (isNum(jr.windows_done)) r.windowsDone = jr.windows_done;
      r.error = jr.error ? String(jr.error) : null;
      r.errorCode = jr.error_code || null;
      r.retryAt = isNum(jr.retry_at) ? jr.retry_at : null;
      r.chunk = jr.chunk && isNum(jr.chunk.from) ? jr.chunk : null;
      r.drafts = r.stage === 'transcribing' && Array.isArray(jr.drafts) ? jr.drafts : [];
      if (isNum(jr.elapsed)) r.elapsed = jr.elapsed;
      r.score = jr.score || null;
      if (['loading', 'transcribing', 'done', 'error'].includes(r.stage) || r.segments.length) r.started = true;
      if (r.stage === 'transcribing' && !r.t0) r.t0 = Date.now();
      if (runFinished(r) && !r.t1) r.t1 = Date.now();
      if (!runFinished(r)) r.t1 = 0;
      if (metaOnly) return;
      const segs = Array.isArray(jr.segments) ? jr.segments : [];
      // since_runs asked only for new segments; if a server sends them all anyway, the known ones are skipped
      const total = isNum(jr.total_segments) ? jr.total_segments : r.segments.length + segs.length;
      const first = Math.max(0, total - segs.length);
      const fresh = segs.slice(Math.max(0, r.segments.length - first));
      if (fresh.length) addSegments(it, r, fresh);
      if (before !== r.stage) onRunStage(it, r);
    });
    if (renamed) paintRunNames(it);
    if (topStage === 'cancelled') settleRuns(it, 'cancelled');
  }

  function onRunStage(it, r) {
    const k = it.runs.indexOf(r);
    if (runFinished(r)) paintCmpColumn(it, k);
    if (r.stage === 'done' && it.status === 'processing') announce(`${modelName(r.key)} finished ${it.name}`);
    if (r.stage === 'error') announce(`${modelName(r.key)} failed: ${failTitle(r)}`);
    if (r === shownRun(it)) paintTranscriptState(it);
  }

  // The job ended: runs still open end with it (stopped), so no column keeps a loading placeholder
  function settleRuns(it, outcome) {
    if (!isMulti(it)) return;
    it.runs.forEach((r, k) => {
      if (!runFinished(r)) {
        r.stage = outcome === 'done' ? 'done' : 'cancelled';
        if (!r.t1) r.t1 = Date.now();
      }
      paintCmpColumn(it, k);
    });
  }

  // ── A failed model: short title by error code, the server's words (clamped), the reset time, retry actions ──
  const FAIL_TITLE = {
    gemini_quota: 'Daily limit used up', gemini_rate: 'Rate limit', gemini_auth: 'API key rejected', memory: 'Not enough memory', gemini: 'Gemini error',
    internal: 'Something went wrong', cancelled: 'Stopped',
  };
  const failTitle = (r) => (r.stage === 'cancelled' ? 'Stopped' : FAIL_TITLE[r.errorCode] || 'Something went wrong');
  function resetsIn(at) {
    const left = Math.round(Number(at) - Date.now() / 1000);
    if (!(left > 0)) return 'The limit should have reset by now';
    if (left < 60) return 'Resets in under a minute';
    const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60);
    return `Resets in ${h ? `${h} h ` : ''}${m} min`;
  }
  // Retry runs the model again on the audio and windows the server kept; a cancelled job keeps nothing
  const canRetryRun = (it, r) => Boolean(it.jobId && it.hasRuns && r && (r.stage === 'error' || (r.stage === 'cancelled' && it.status !== 'cancelled')));
  function retryActions(it, k, compact) {
    const r = it.runs[k];
    const busy = it.busy && it.busy.k === k ? it.busy.act : '';
    const quota = r.errorCode === 'gemini_quota';
    const spin = '<span class="spinner-sm" aria-hidden="true"></span>';
    const dis = it.busy ? ' disabled' : '';
    const name = esc(modelName(r.key));
    if (compact) {
      return `<button type="button" class="up-link-btn" data-run-act="retry" data-k="${k}"${dis} aria-label="${quota ? 'Retry anyway' : 'Retry'}: ${name}">${busy === 'retry' ? spin : icon('refresh', 12)}${quota ? 'Retry anyway' : 'Retry'}</button>`
        + `<button type="button" class="up-link-btn" data-run-act="other" data-k="${k}"${dis} aria-haspopup="menu" aria-expanded="false" aria-label="Try another model instead of ${name}">${busy === 'other' ? spin : ''}Other model${icon('chevron', 12)}</button>`;
    }
    return `<button type="button" class="btn ${quota ? 'btn-secondary' : 'btn-primary'} btn-sm" data-run-act="retry" data-k="${k}"${dis} aria-label="${quota ? 'Retry anyway' : 'Retry'}: ${name}">${busy === 'retry' ? spin : icon('refresh', 15)}${quota ? 'Retry anyway' : 'Retry'}</button>`
      + `<button type="button" class="btn ${quota ? 'btn-primary' : 'btn-secondary'} btn-sm" data-run-act="other" data-k="${k}"${dis} aria-haspopup="menu" aria-expanded="false">${busy === 'other' ? spin : ''}Try another model${icon('chevron', 14)}</button>`;
  }
  // The server's own words: muted, two lines, "More" opens the rest
  function failText(it, k) {
    const r = it.runs[k];
    const text = r.stage === 'cancelled' ? 'This model was stopped before it finished.' : r.error || r.message || 'Something went wrong while transcribing.';
    const open = Boolean(it.errOpen && it.errOpen[k]);
    return `<p class="up-fail-text${open ? ' is-open' : ''}" id="up-ft-${it.id}-${k}">${esc(text)}</p>`
      + `<button type="button" class="up-link-btn up-fail-more" data-run-act="more" data-k="${k}" aria-expanded="${open}" aria-controls="up-ft-${it.id}-${k}" hidden>${open ? 'Less' : 'More'}</button>`;
  }
  function failHead(r) {
    return `<strong class="up-fail-title">${esc(failTitle(r))}</strong>`
      + (r.errorCode === 'gemini_quota' && r.retryAt ? `<span class="up-reset" data-at="${r.retryAt}">${esc(resetsIn(r.retryAt))}</span>` : '');
  }
  // "More" only where the text is really cut off
  function fitFailText(scope) {
    requestAnimationFrame(() => scope.querySelectorAll('.up-fail-text').forEach((p) => {
      const more = p.nextElementSibling;
      if (!more || !more.classList.contains('up-fail-more')) return;
      more.hidden = !p.classList.contains('is-open') && p.scrollHeight <= p.clientHeight + 1;
    }));
  }

  // Waiting models take turns: "Next", "2nd in line"... from the server's "Waiting for <model>" chain
  function queuePos(it, r) {
    const seen = new Set();
    let pos = 1, cur = r;
    for (;;) {
      seen.add(cur);
      const m = /^Waiting for (.+)$/.exec(cur.message || '');
      const ahead = m && it.runs.find((x) => !seen.has(x) && modelName(x.key) === m[1].trim());
      if (!ahead || ahead.stage !== 'waiting') return pos;
      pos += 1;
      cur = ahead;
    }
  }
  const ORD = (n) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

  function runNote(it, r) {
    const j = it.job || {};
    const n = r.segments.length;
    if (r.stage === 'waiting') {
      if (it.status !== 'processing' || it.step < S_TRANSCRIBE) return 'Starts once the audio is ready';
      const m = /^Waiting for (.+)$/.exec(r.message || '');
      // "Waiting for <model>" is a turn in line; anything else (the model is busy with another file) is said as is
      if (!m) return r.message && r.message !== 'Waiting' ? r.message : 'Starting';
      if (!it.runs.some((x) => x !== r && modelName(x.key) === m[1].trim())) return r.message;
      const p = queuePos(it, r);
      return p === 1 ? 'Next' : `${ORD(p)} in line`;
    }
    if (r.stage === 'loading') return r.message || 'Loading the model';
    if (r.stage === 'done') {
      const took = isNum(r.elapsed) ? r.elapsed : r.t0 && r.t1 ? (r.t1 - r.t0) / 1000 : null;
      const parts = [];
      if (took != null) parts.push(`Took ${fmt(took)}`);
      if (took > 0 && isNum(j.audio_seconds) && j.audio_seconds > 0) parts.push(`${(j.audio_seconds / took).toFixed(1)}× real time`);
      parts.push(n ? `${n} segment${n === 1 ? '' : 's'}` : 'no speech found');
      if (r.score && isNum(r.score.value)) parts.push(`${String(r.score.metric || 'score').toUpperCase()} ${(r.score.value * 100).toFixed(1)}%`);
      return parts.join(' · ');
    }
    if (r.stage === 'cancelled') return n ? `${n} segment${n === 1 ? '' : 's'} kept` : 'No text yet';
    return '';
  }

  // One compact row per model: icon · name + status · what it is doing · eta or actions; a failed row adds its reason
  function paintRuns(it) {
    const el = it.el;
    const st = it.status;
    const active = st === 'uploading' || st === 'processing';
    const show = isMulti(it) && (active || it.runs.some((r) => r.started));
    el.runs.hidden = !show;
    if (!show) return;
    el.runs.classList.toggle('is-summary', !active);
    it.runs.forEach((r, k) => {
      const li = el.runs.children[k];
      if (!li) return;
      const failed = r.stage === 'error' || r.stage === 'cancelled';
      const retry = failed && canRetryRun(it, r);
      const busy = it.busy && it.busy.k === k ? it.busy.act : '';
      const sig = [r.key, r.stage, retry, busy, Boolean(it.busy), r.error, r.errorCode, r.retryAt, it.errOpen && it.errOpen[k]].join('|');
      if (li.dataset.sig !== sig) {
        const first = !li.dataset.sig;
        li.dataset.sig = sig;
        li.dataset.stage = r.stage;
        const name = esc(modelName(r.key));
        let mid = '', end = '', fail = '';
        if (r.stage === 'transcribing') {
          mid = `<span class="up-mini"><span class="progress up-mini-bar" role="progressbar" aria-label="${name} progress" aria-valuemin="0" aria-valuemax="100"><span class="progress-bar is-active"></span></span><span class="up-run-pct"></span><span class="up-run-chunk"></span></span>`;
          end = '<span class="up-run-eta"></span>';
        } else if (r.stage === 'error') {
          mid = `<span class="up-run-note up-fail-head">${failHead(r)}</span>`;
        } else mid = '<span class="up-run-note"></span>';
        if (failed) {
          end = retry ? `<span class="up-run-actions">${retryActions(it, k)}</span>` : '';
          if (r.stage === 'error') fail = `<div class="up-run-fail">${failText(it, k)}</div>`;
        }
        li.innerHTML = `
          <span class="up-run-icon" data-tone="${modelIcon(r.key) === 'cloud' ? 'warning' : 'accent'}">${icon(modelIcon(r.key), 15)}</span>
          <span class="up-run-id"><span class="up-run-name">${name}</span><span class="up-run-chip">${(RUN_CHIP[r.stage] || RUN_CHIP.waiting)()}</span></span>
          <span class="up-run-mid">${mid}</span>
          <span class="up-run-end">${end}</span>${fail}`;
        if (!first) li.classList.remove('is-changed'), void li.offsetWidth, li.classList.add('is-changed');
        if (fail) fitFailText(li);
      }
      // Numbers that move between polls are written in place (the bar glides instead of being rebuilt)
      if (r.stage === 'transcribing') {
        const pct = Math.floor(r.progress * 100);
        const fill = li.querySelector('.up-mini-bar .progress-bar');
        if (fill) fill.style.width = `${pct}%`;
        const bar = li.querySelector('.up-mini-bar');
        if (bar) bar.setAttribute('aria-valuenow', String(pct));
        const p = li.querySelector('.up-run-pct');
        if (p && p.textContent !== `${pct}%`) p.textContent = `${pct}%`;
        const c = li.querySelector('.up-run-chunk');
        const ct = chunkText(r.chunk);
        if (c && c.textContent !== ct) c.textContent = ct;
        const e = li.querySelector('.up-run-eta');
        const eta = etaText(r.eta);
        if (e && e.textContent !== (eta ? `about ${eta}` : '')) e.textContent = eta ? `about ${eta}` : '';
      } else if (r.stage !== 'error') {
        const note = li.querySelector('.up-run-note');
        const t = runNote(it, r);
        if (note && note.textContent !== t) note.textContent = t;
      }
    });
  }

  // ── Retry one model (or another model in its place) on the audio the server kept ──
  function resetRun(it, k, key, keepState) {
    const old = it.runs[k];
    const r = newRun(key || old.key);
    if (keepState) Object.assign(r, { stage: old.stage, message: old.message, progress: old.progress, eta: old.eta, started: old.started, t0: old.t0, chunk: old.chunk });
    it.runs[k] = r;
    if (k === 0) { it.segments = r.segments; it.langs = r.langs; it.since = 0; }
    if (it.errOpen) delete it.errOpen[k];
    if (isMulti(it)) {
      it.cmp.rows.forEach((tr, i) => {
        const td = tr.children[k + 1];
        if (td) { delete td.dataset.filled; td.dataset.state = 'queued'; td.classList.remove('is-settling'); td.innerHTML = cmpPlaceholder(r); }
        updateDiff(it, i);
      });
      const li = it.el.runs.children[k];
      if (li) li.dataset.sig = '';
    }
    paintRunNames(it);
    if (r === shownRun(it) || !isMulti(it)) renderTranscript(it);
  }

  // A finished job opens again: the card goes back to "Transcribe" with Cancel, and polling starts over
  function reopen(it) {
    if (it.status === 'processing') return;
    // The old numbers (100%) must not hold the bar up: the next poll brings the real ones
    it.job = Object.assign({}, it.job, { stage: 'transcribing', progress: 0.3, stage_progress: null, eta: null });
    Object.assign(it, { status: 'processing', stage: 'transcribing', step: S_TRANSCRIBE, failedStep: -1, error: null, errorCode: null,
      cancelling: false, shownPct: 0, lastChange: Date.now(), stallSince: 0 });
    it.el.stats.hidden = true;
    if (!it.expanded) setExpanded(it, true);
    paint(it);
    paintQueue();
    ensureTicker();
    poll(it);
  }

  // "Run again": the server runs a stopped or failed job again from the copy it kept (no upload)
  async function restartJob(it) {
    if (!it.jobId || it.restarting) return;
    it.restarting = true;
    paint(it);
    try {
      const resp = await fetch(`/api/job/${encodeURIComponent(it.jobId)}/restart`, { method: 'POST' });
      let body = null;
      try { body = await resp.json(); } catch (e) { /* not JSON */ }
      if (!resp.ok) {
        const msg = body && typeof body.detail === 'string' ? body.detail : `The server answered ${resp.status}`;
        toast(`Couldn't run ${it.name} again: ${msg}`, resp.status === 409 ? 'warning' : 'error');
        return;
      }
      it.resetAt = Date.now();
      const converted = Boolean(it.job && it.job.converted);
      if (!converted) { it.chunks = null; it.el.cmpBody.innerHTML = ''; it.cmp = { rows: [], times: [], diff: 0 }; it.el.waveRegions.innerHTML = ''; }
      it.runs.forEach((r, k) => { if (!converted || r.stage !== 'done') resetRun(it, k, r.key); });
      it.job = Object.assign({}, it.job, { stage: 'queued', can_restart: false, error: null, error_code: null, progress: 0, stage_progress: null, eta: null, queue_position: null, ahead: [] });
      Object.assign(it, { status: 'processing', stage: 'queued', step: S_QUEUE, failedStep: -1, error: null,
        errorCode: null, cancelling: false, shownPct: 0, lastChange: Date.now(), stallSince: 0, startedAt: Date.now() });
      it.el.stats.hidden = true;
      if (!it.expanded) setExpanded(it, true);
      toast(`${it.name} runs again`, 'info');
      announce(`${it.name} runs again`);
      paintQueue();
      ensureTicker();
      poll(it);
    } catch (e) {
      toast(`Couldn't reach the server to run ${it.name} again.`, 'error');
    } finally {
      it.restarting = false;
      paint(it);
    }
  }

  async function retryRun(it, k, newModel) {
    const r = it.runs[k];
    if (!r || it.busy || !canRetryRun(it, r)) return;
    it.busy = { k, act: newModel ? 'other' : 'retry' };
    paint(it);
    const fd = new FormData();
    fd.append('model', r.key);
    if (newModel) fd.append('new_model', newModel);
    try {
      const resp = await fetch(`/api/job/${encodeURIComponent(it.jobId)}/retry`, { method: 'POST', body: fd });
      let body = null;
      try { body = await resp.json(); } catch (e) { /* not JSON */ }
      if (!resp.ok) {
        let msg = body && body.detail;
        if (Array.isArray(msg)) msg = msg.map((d) => d && (d.msg || d.message)).filter(Boolean).join('; ');
        msg = typeof msg === 'string' && msg ? msg : `The server answered ${resp.status}`;
        toast(`Couldn't run ${modelName(newModel || r.key)} again: ${msg.charAt(0).toLowerCase()}${msg.slice(1)}`, resp.status === 409 ? 'warning' : 'error');
        return;
      }
      it.resetAt = Date.now();
      it.busy = null;
      resetRun(it, k, (body && body.model) || newModel || r.key);
      const name = modelName(it.runs[k].key);
      toast(newModel ? `${name} runs in place of ${modelName(r.key)}` : `${name} runs again`, 'info');
      announce(newModel ? `${name} runs in place of ${modelName(r.key)} on ${it.name}` : `${name} runs again on ${it.name}`);
      reopen(it);
    } catch (e) {
      toast(`Couldn't reach the server to retry ${modelName(r.key)}. Check that it is still running.`, 'error');
    } finally {
      it.busy = null;
      paint(it);
    }
  }

  // "Try another model": every model not already in this job; Gemini first after a Gemini failure
  const GROUP_NAMES = { local: 'Your models', whisper: 'Whisper · OpenAI', gemini: 'Gemini · Google cloud' };
  const groupOfModel = (m) => (m.group === 'gemini' || m.cloud === true || String(m.key).startsWith('gemini/') ? 'gemini'
    : m.group === 'whisper' || String(m.key).startsWith('whisper') ? 'whisper' : 'local');
  let altMenu = null;
  function closeAltMenu(refocus) {
    if (!altMenu) return;
    const { panel, trigger } = altMenu;
    altMenu = null;
    trigger.setAttribute('aria-expanded', 'false');
    panel.classList.add('closing');
    setTimeout(() => panel.remove(), 150);
    if (refocus && document.body.contains(trigger)) trigger.focus({ preventScroll: true });
  }
  function openAltMenu(it, k, trigger) {
    if (altMenu && altMenu.trigger === trigger) { closeAltMenu(true); return; }
    closeAltMenu(false);
    const r = it.runs[k];
    const inJob = new Set(it.runs.map((x) => x.key));
    const all = ((app().info && app().info.models) || []).filter((m) => m && m.key && !inJob.has(m.key) && m.ready !== false);
    const order = groupOfModel(r.key ? (modelInfo(r.key) || { key: r.key }) : {}) === 'gemini' ? ['gemini', 'local', 'whisper'] : ['local', 'whisper', 'gemini'];
    const panel = document.createElement('div');
    panel.className = 'menu-panel up-alt-menu';
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', `Run another model instead of ${modelName(r.key)}`);
    const groups = order.map((g) => [g, all.filter((m) => groupOfModel(m) === g)]).filter(([, ms]) => ms.length);
    panel.innerHTML = `<div class="menu-head">Run instead of ${esc(modelName(r.key))}</div>` + (groups.length ? groups.map(([g, ms]) => `
      <div class="menu-group" role="group" aria-label="${esc(GROUP_NAMES[g])}">
        <div class="menu-head">${esc(GROUP_NAMES[g])}</div>
        ${ms.map((m) => {
          const sub = g === 'gemini' ? 'Google cloud · audio is sent to Google'
            : m.downloaded === false && m.size ? `${m.size} download, first time only` : m.sub || '';
          return `<button type="button" class="menu-item" role="menuitem" data-key="${esc(m.key)}">${icon(modelIcon(m.key), 16)}
            <span class="menu-item-text"><span>${esc(modelName(m.key))}</span>${sub ? `<span class="menu-item-sub${g === 'gemini' || m.downloaded === false ? ' is-warning' : ''}">${esc(sub)}</span>` : ''}</span>
            ${m.downloaded === false && g !== 'gemini' ? `<span class="menu-item-flag">${icon('download', 14)}</span>` : ''}</button>`;
        }).join('')}
      </div>`).join('') : '<p class="up-alt-empty">Every available model is already in this job.</p>');
    document.body.appendChild(panel);
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      panel.style.maxHeight = '';
      const pw = panel.offsetWidth, ph = panel.offsetHeight;
      const below = innerHeight - rect.bottom - 8;
      const flip = ph > below && rect.top > below;
      panel.dataset.placement = flip ? 'top' : 'bottom';
      panel.style.left = `${Math.max(8, Math.min(rect.right - pw, innerWidth - pw - 8))}px`;
      panel.style.top = `${flip ? Math.max(8, rect.top - 6 - Math.min(ph, rect.top - 14)) : rect.bottom + 6}px`;
      panel.style.maxHeight = `${Math.max(160, flip ? rect.top - 14 : below - 6)}px`;
      panel.style.overflowY = 'auto';
    };
    place();
    trigger.setAttribute('aria-expanded', 'true');
    altMenu = { panel, trigger, place };
    const items = () => Array.from(panel.querySelectorAll('.menu-item'));
    requestAnimationFrame(() => { const f = items()[0]; if (f) f.focus({ preventScroll: true }); });
    panel.addEventListener('click', (e) => {
      const b = e.target.closest('.menu-item');
      if (!b) return;
      closeAltMenu(true);
      retryRun(it, k, b.dataset.key);
    });
    panel.addEventListener('keydown', (e) => {
      const list = items(), i = list.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAltMenu(true); return; }
      if (e.key === 'Tab') { closeAltMenu(false); return; }
      if (!list.length) return;
      let n = -1;
      if (e.key === 'ArrowDown') n = (i + 1) % list.length;
      else if (e.key === 'ArrowUp') n = (i - 1 + list.length) % list.length;
      else if (e.key === 'Home') n = 0;
      else if (e.key === 'End') n = list.length - 1;
      if (n >= 0) { e.preventDefault(); list[n].focus(); }
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (altMenu && !altMenu.panel.contains(e.target) && !altMenu.trigger.contains(e.target)) closeAltMenu(false);
  }, true);
  // The menu follows its button; it closes if the button goes away (the row was rebuilt)
  const followAltMenu = (e) => {
    if (!altMenu || (e && altMenu.panel.contains(e.target))) return;
    if (!document.body.contains(altMenu.trigger)) closeAltMenu(false);
    else altMenu.place();
  };
  window.addEventListener('resize', () => followAltMenu());
  window.addEventListener('scroll', followAltMenu, true);

  // Retry / another model / "More": one listener per card, wherever the buttons are (row, column, tab, error box)
  function bindRunActions(it) {
    it.el.card.addEventListener('click', (e) => {
      const b = e.target.closest('[data-run-act]');
      if (!b || b.disabled) return;
      e.stopPropagation();
      const k = Number(b.dataset.k) || 0;
      if (b.dataset.runAct === 'retry') retryRun(it, k);
      else if (b.dataset.runAct === 'other') openAltMenu(it, k, b);
      else if (b.dataset.runAct === 'more') {
        it.errOpen = it.errOpen || {};
        it.errOpen[k] = !it.errOpen[k];
        const p = document.getElementById(b.getAttribute('aria-controls'));
        if (p) p.classList.toggle('is-open', it.errOpen[k]);
        b.textContent = it.errOpen[k] ? 'Less' : 'More';
        b.setAttribute('aria-expanded', String(it.errOpen[k]));
        const li = it.el.runs.children[k];
        if (li) li.dataset.sig = [it.runs[k].key, it.runs[k].stage, canRetryRun(it, it.runs[k]), '', Boolean(it.busy), it.runs[k].error, it.runs[k].errorCode, it.runs[k].retryAt, it.errOpen[k]].join('|');
      }
    });
  }

  // Header + tab status per model, the skeleton row while text is still coming
  function paintMultiResults(it) {
    if (!isMulti(it)) return;
    const el = it.el;
    it.runs.forEach((r, k) => {
      const pct = Math.floor(r.progress * 100);
      const label = r.stage === 'done' ? `${icon('check', 13)}<span class="sr-only">Done</span>`
        : r.stage === 'error' ? `${icon('alert', 13)}Failed`
          : r.stage === 'cancelled' ? 'Stopped'
            : r.stage === 'transcribing' || r.stage === 'loading' ? `<span class="up-run-live" aria-hidden="true"></span>${pct}%` : 'Waiting';
      const retry = canRetryRun(it, r);
      const busy = it.busy ? `${it.busy.k}:${it.busy.act}` : '';
      const key = `${r.key}|${r.stage}|${r.errorCode}|${r.stage === 'transcribing' || r.stage === 'loading' ? pct : ''}|${retry}|${busy}`;
      const th = el.cmpHead.querySelector(`th[data-k="${k}"]`);
      const tab = el.tabs.querySelector(`[data-k="${k}"]`);
      // A failed column says why in a word and offers the same Retry / another model as its row
      const thLabel = r.stage === 'error' ? `${icon('alert', 13)}${esc(failTitle(r))}` : label;
      [[th && th.querySelector('.up-cmp-st'), thLabel + (retry ? `<span class="up-cmp-acts">${retryActions(it, k, true)}</span>` : '')],
        [tab && tab.querySelector('.up-tab-st'), label]].forEach(([s, html]) => {
        if (!s || s.dataset.key === key) return;
        s.dataset.key = key;
        s.dataset.stage = r.stage;
        s.innerHTML = html;
      });
      if (th) th.title = r.stage === 'error' ? `${modelName(r.key)} failed: ${r.error || ''}` : '';
      if (tab) tab.title = r.stage === 'error' ? `${modelName(r.key)} failed: ${r.error || ''}` : '';
    });
    // "One model" on a failed model: its reason and the retry actions above its (partial) text
    const sr = shownRun(it);
    const k = it.runs.indexOf(sr);
    const alertOn = it.view === 'one' && sr && (sr.stage === 'error' || (sr.stage === 'cancelled' && canRetryRun(it, sr)));
    el.tabAlert.hidden = !alertOn;
    if (alertOn) {
      const akey = [k, sr.key, sr.stage, sr.error, sr.retryAt, canRetryRun(it, sr), it.busy ? `${it.busy.k}:${it.busy.act}` : '', it.errOpen && it.errOpen[k]].join('|');
      if (el.tabAlert.dataset.key !== akey) {
        el.tabAlert.dataset.key = akey;
        el.tabAlert.innerHTML = `<span class="up-fail-icon">${icon('alert', 16)}</span>
          <div class="up-fail-body"><div class="up-fail-head">${failHead(sr)}</div>${sr.stage === 'error' ? failText(it, k) : ''}</div>
          ${canRetryRun(it, sr) ? `<div class="up-run-actions">${retryActions(it, k)}</div>` : ''}`;
        fitFailText(el.tabAlert);
      }
    }
    const open = it.status === 'processing' && it.runs.some((r) => !runFinished(r)) && !chunkMode(it);
    let skel = el.cmpBody.querySelector('.up-cmp-skelrow');
    if (open && !skel) {
      skel = document.createElement('tr');
      skel.className = 'up-cmp-skelrow';
      skel.setAttribute('aria-hidden', 'true');
      el.cmpBody.appendChild(skel);
    } else if (!open && skel) skel.remove();
    // The "more is coming" row only has a placeholder under the models still working
    const skelKey = it.runs.map((r) => (runFinished(r) ? 0 : 1)).join('');
    if (open && skel.dataset.key !== skelKey) {
      skel.dataset.key = skelKey;
      skel.innerHTML = `<th class="up-cmp-time"><span class="skeleton" style="width:38px"></span></th>${it.runs.map((r) => `<td>${runFinished(r) ? '' : '<span class="skeleton up-cmp-skel"></span>'}</td>`).join('')}`;
    }
  }

  // An empty cell: "In line" until its model writes it (typed by paintSlots), "—" when that model has finished
  function cmpPlaceholder(r) {
    return runFinished(r) ? '<p class="up-cmp-text" data-base="up-cmp-text"><span class="up-slot-note">—</span></p>'
      : '<p class="up-cmp-text" data-base="up-cmp-text"><span class="up-slot-note">In line</span></p>';
  }

  // A row per decode window: created by the first model that reaches it, filled in as the others catch up
  function cmpCell(it, k, i, seg, animate) {
    const body = it.el.cmpBody;
    let tr = it.cmp.rows[i];
    if (!tr) {
      it.cmp.times[i] = { start: seg.start, end: seg.end };
      tr = cmpRow(it, i);
      body.insertBefore(tr, body.querySelector('.up-cmp-skelrow'));
    }
    const td = tr.children[k + 1];
    if (!td) return;
    if (!td.firstElementChild) td.innerHTML = cmpPlaceholder(it.runs[k]);
    setSlotFinal(td.firstElementChild, seg, Boolean(animate));
    updateDiff(it, i);
  }

  function updateDiff(it, i) {
    const tr = it.cmp.rows[i];
    if (!tr) return;
    const texts = it.runs.map((r) => r.segments[i]).filter(Boolean).map((s) => normText(s.text));
    const diff = texts.length > 1 && new Set(texts).size > 1;
    if (diff === tr.classList.contains('is-diff')) return;
    tr.classList.toggle('is-diff', diff);
    it.cmp.diff += diff ? 1 : -1;
    const ts = tr.querySelector('.up-ts');
    if (ts) ts.setAttribute('aria-label', `Play from ${fmt(it.cmp.times[i].start)}${diff ? ' · the models disagree here' : ''}`);
  }

  function paintCmpColumn(it, k) {
    const r = it.runs[k];
    if (!r || !isMulti(it)) return;
    it.cmp.rows.forEach((tr, i) => {
      const td = tr.children[k + 1];
      if (td && !td.dataset.filled && !r.segments[i]) { td.innerHTML = cmpPlaceholder(r); td.dataset.state = runFinished(r) ? 'none' : 'queued'; }
    });
  }

  // ── More detail per stage: the queue, live numbers, the Details log ──
  const queueLabel = (j) => (isNum(j.queue_position) && j.queue_position > 0 ? (j.queue_position === 1 ? 'Next' : `${ORD(j.queue_position)} in line`) : 'Waiting');
  const STAGE_SHORT = { queued: 'Waiting', probing: 'Reading', converting: 'Converting', detecting: 'Finding speech', transcribing: 'Transcribing', done: 'Done', error: 'Failed', cancelled: 'Stopped' };
  const chunkText = (c) => {
    if (!c || !isNum(c.from)) return '';
    const many = isNum(c.to) && c.to > c.from;
    return `Chunk${many ? 's' : ''} ${c.from}${many ? `–${c.to}` : ''}${isNum(c.of) ? ` of ${c.of}` : ''}${isNum(c.start) && isNum(c.end) ? ` · ${fmt(c.start)}–${fmt(c.end)}` : ''}`;
  };
  const speedText = (x) => (x >= 10 ? Math.round(x) : x.toFixed(1));

  // The numbers under the meta line: how far the conversion is, what the voice finder found, which chunk is decoding
  function detailText(it) {
    const j = it.job || {};
    const d = j.detail || {};
    if (it.status !== 'processing') return '';
    if (it.stage === 'converting' && isNum(d.done_s)) {
      return `${fmt(d.done_s)}${isNum(d.total_s) ? ` of ${fmt(d.total_s)}` : ''} converted${isNum(d.speed) && d.speed > 0 ? ` · ${speedText(d.speed)}× real time` : ''}`;
    }
    if (it.stage === 'detecting' && isNum(d.block)) {
      return `Block ${d.block}${isNum(d.blocks) ? ` of ${d.blocks}` : ''}${isNum(d.speech_s) ? ` · ${fmt(d.speech_s)} of speech found so far` : ''}`;
    }
    if (it.stage === 'transcribing' && !isMulti(it)) {
      const r = it.runs[0];
      // The one model is busy with another file's batch: say so instead of a chunk that is not moving
      if (r.stage === 'waiting' && r.message && r.message !== 'Waiting') return r.message;
      return chunkText(r.chunk);
    }
    return '';
  }

  // Queued: where the file is in line, and what the server is busy with before it
  function paintQueueBox(it) {
    const el = it.el;
    const j = it.job || {};
    const on = it.status === 'processing' && it.stage === 'queued' && (isNum(j.queue_position) || Array.isArray(j.ahead));
    el.qbox.hidden = !on;
    if (!on) { el.qbox.dataset.key = ''; return; }
    const ahead = Array.isArray(j.ahead) ? j.ahead.slice(0, 4) : [];
    const key = queueLabel(j) + JSON.stringify(ahead.map((a) => [a.id, a.name, a.stage, Math.floor((Number(a.progress) || 0) * 100)]));
    if (el.qbox.dataset.key === key) return;
    const fresh = !el.qbox.dataset.key;
    el.qbox.dataset.key = key;
    const n = Array.isArray(j.ahead) ? j.ahead.length : 0;
    el.qbox.innerHTML = `
      <div class="up-qhead"><strong>${esc(queueLabel(j))}</strong><span>${n ? `${n} file${n === 1 ? '' : 's'} ahead · ` : ''}the server works on 2 files at a time</span></div>
      ${ahead.length ? `<ul class="up-ahead${fresh ? '' : ' is-still'}" aria-label="Files ahead of this one">${ahead.map((a) => {
        const pct = Math.floor(clamp01(a.progress) * 100);
        return `<li class="up-ahead-row" data-stage="${esc(a.stage || '')}">
          <span class="up-ahead-name" title="${esc(a.name || '')}">${esc(a.name || 'Another file')}</span>
          <span class="up-ahead-stage">${esc(STAGE_SHORT[a.stage] || a.stage || '')}</span>
          <span class="progress up-ahead-bar" aria-hidden="true"><span class="progress-bar${a.stage === 'queued' ? '' : ' is-active'}" style="width:${pct}%"></span></span>
          <span class="up-ahead-pct">${a.stage === 'queued' ? '' : `${pct}%`}</span>
        </li>`;
      }).join('')}</ul>` : ''}
      <a href="#activity" class="up-link-btn up-qlink" data-act="activity">See all activity${icon('chevron', 12)}</a>`;
  }

  // Find speech: the waveform lights up block by block; the bars in "speech" places glow in the accent
  const SPEECH = [0, 1, 1, 1, 0, 0, 1, 1, 1, 1, 0, 1, 1, 0, 0, 0, 1, 1, 1, 1, 0];
  function updateVisual(it) {
    if (it.visualKey !== 'detect') return;
    const j = it.job || {};
    const d = j.detail || {};
    const frac = isNum(d.block) && isNum(d.blocks) && d.blocks > 0 ? d.block / d.blocks : clamp01(j.stage_progress);
    const lit = Math.round(frac * SPEECH.length);
    it.el.visual.querySelectorAll('.up-wave.is-wide i').forEach((b, i) => b.classList.toggle('is-on', i < lit));
  }

  function logTime(t) {
    try { return new Date(Number(t) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }); } catch (e) { return ''; }
  }
  const LOG_ICON = { ok: 'check', warn: 'alert', error: 'x', info: 'clock' };
  // Details: every step the server wrote down, newest at the bottom; follows while open and scrolled down
  function paintLog(it) {
    const el = it.el;
    const log = it.job && Array.isArray(it.job.log) ? it.job.log : null;
    el.log.hidden = !log || !log.length;
    if (!log || !log.length) return;
    const list = el.logList;
    if (log.length < (it.logN || 0) || it.logFirst !== log[0].t) { list.innerHTML = ''; it.logN = 0; }
    it.logFirst = log[0].t;
    if (log.length === it.logN) return;
    const near = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    const frag = document.createDocumentFragment();
    log.slice(it.logN || 0).forEach((e) => {
      const li = document.createElement('li');
      const level = ['ok', 'warn', 'error'].includes(e.level) ? e.level : 'info';
      li.className = 'up-log-row';
      li.dataset.level = level;
      const km = KHMER.test(e.text || '');
      li.innerHTML = `<time>${esc(logTime(e.t))}</time><span class="up-log-ic">${level === 'info' ? '<i></i>' : icon(LOG_ICON[level], 12)}</span>`
        + `<span class="up-log-text${km ? ' km' : ''}">${e.model ? `<span class="up-log-model">${esc(modelName(e.model))}</span>` : ''}${esc(e.text || '')}</span>`;
      frag.appendChild(li);
    });
    list.appendChild(frag);
    it.logN = log.length;
    el.logCount.textContent = String(log.length);
    const last = log[log.length - 1];
    el.logLast.textContent = last ? `${e2m(last)}${last.text || ''}` : '';
    if (!list.hidden && near) list.scrollTop = list.scrollHeight;
  }
  const e2m = (e) => (e.model ? `${modelName(e.model)}: ` : '');

  // ── A job started elsewhere (Activity panel, another tab, before a reload) shown as a card here ──
  function makeItem(over) {
    const it = Object.assign({
      id: `f${++seq}`, file: null, name: 'untitled', size: 0, type: '', kind: 'other',
      status: 'pending', stage: null, step: -1, failedStep: -1, uploadPct: 0, loaded: 0, speed: 0, eta: 0,
      jobId: null, job: null, since: 0, error: null, errorCode: null,
      expanded: false, userToggled: false, el: null, xhr: null, objectUrl: null, shownPct: 0,
      lastKey: '', lastChange: 0, stallSince: 0, cancelling: false, cancelRequested: false, netFails: 0,
      player: null, playerSrc: null, curSeg: -1, userScrollAt: 0, announced: '',
      models: [], runs: [newRun(null)], sel: 0, view: 'cmp', cmp: { rows: [], times: [], diff: 0 },
      resetAt: 0, hasRuns: false, busy: null, errOpen: {}, logN: 0,
    }, over || {});
    it.segments = it.runs[0].segments;
    it.langs = it.runs[0].langs;
    return it;
  }

  async function openJob(id) {
    id = String(id || '');
    if (!id || !root) return;
    const have = items.find((o) => o.jobId === id);
    if (have) {
      if (!have.expanded) setExpanded(have, true);
      have.el.card.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
      return;
    }
    let j;
    try {
      const r = await fetch(`/api/job/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (r.status === 404) { toast('That job is no longer on the server.', 'warning'); return; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      j = await r.json();
    } catch (e) {
      toast("Couldn't reach the server to open that job.", 'error');
      return;
    }
    if (items.some((o) => o.jobId === id)) return; // opened twice quickly
    const name = j.name || (j.media && j.media.name) || `Job ${id}`;
    const info = typeInfo(name, '', j.media && j.media.kind);
    const models = Array.isArray(j.models) && j.models.length ? j.models.map(String) : [j.model ? String(j.model) : null];
    const runs = models.map(newRun);
    const it = makeItem({
      name, size: isNum(j.size) ? j.size : j.media && isNum(j.media.size) ? j.media.size : 0, kind: info.kind,
      status: 'processing', stage: j.stage || 'queued', step: STAGE_STEP[j.stage] != null ? STAGE_STEP[j.stage] : S_QUEUE,
      jobId: id, remote: true, models: models.filter(Boolean), runs, startedAt: isNum(j.created) ? j.created * 1000 : Date.now(),
      lastChange: Date.now(),
    });
    it.segments = runs[0].segments;
    it.langs = runs[0].langs;
    items.push(it);
    batch = running ? batch.concat(it.id) : batch;
    buildCard(it);
    buildRunsUI(it);
    it.quiet = true; // a finished job opened later does not toast "transcribed" again
    applyJob(it, j);
    it.quiet = false;
    setExpanded(it, true);
    it.userToggled = true;
    paint(it);
    paintQueue();
    if (it.status === 'processing') { ensureTicker(); poll(it); }
    requestAnimationFrame(() => it.el.card.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' }));
    announce(`${name} opened from the server`);
  }

  // ── Rows made from the chunks: "In line", then the draft typing in, then the final text settling ──
  const GSEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  // Typed by grapheme, so a Khmer vowel sign or subscript never shows up alone (as a dotted circle)
  const graphemes = (s) => (GSEG ? Array.from(GSEG.segment(s), (x) => x.segment) : Array.from(s));
  const slotState = new WeakMap();
  const TYPE_MS = 520; // a draft finishes typing a little before the next one arrives (every ~0.6 s)
  const rangeText = (c) => `${fmt(c.start)}–${fmt(c.end)}`;
  const chunkMode = (it) => Array.isArray(it.chunks) && it.chunks.length > 0;

  function slotOf(h) {
    let st = slotState.get(h);
    if (!st) { st = { mode: '', text: '', g: [], n: 0, span: null, timer: 0 }; slotState.set(h, st); }
    return st;
  }
  const slotBox = (h) => h.closest('.up-seg, td');
  function stopTyping(st) { clearInterval(st.timer); st.timer = 0; }
  function setSlotNote(h, mode, note) {
    const st = slotOf(h);
    const key = `${mode}|${note}`;
    if (st.key === key) return;
    stopTyping(st);
    Object.assign(st, { mode, key, text: '', g: [], n: 0, span: null });
    h.className = h.dataset.base;
    h.removeAttribute('lang');
    h.innerHTML = mode === 'live' ? `<span class="up-slot-note is-live">${esc(note)}<i class="up-caret" aria-hidden="true"></i></span>`
      : `<span class="up-slot-note">${esc(note)}</span>`;
    const box = slotBox(h);
    if (box) box.dataset.state = mode === 'live' ? 'active' : mode;
  }
  // The model's running text for this window: typed in, never re-typed; a revised tail is cut back and types again
  function typeDraft(h, text) {
    const st = slotOf(h);
    if (st.mode !== 'draft') {
      stopTyping(st);
      Object.assign(st, { mode: 'draft', key: '', text: '', g: [], n: 0 });
      h.className = `${h.dataset.base} is-draft${KHMER.test(text) ? ' km' : ''}`;
      h.innerHTML = '<span class="up-draft"></span><i class="up-caret" aria-hidden="true"></i>';
      st.span = h.firstChild;
      const box = slotBox(h);
      if (box) box.dataset.state = 'active';
    }
    if (text === st.text) return;
    const tg = graphemes(text);
    let p = 0;
    const lim = Math.min(st.n, tg.length);
    while (p < lim && st.g[p] === tg[p]) p += 1;
    if (p < st.n) {
      // Beam search changed earlier words: the shown text goes back to what still agrees, with a short fade
      st.n = p;
      st.span.textContent = tg.slice(0, p).join('');
      st.span.classList.remove('is-revised');
      void st.span.offsetWidth;
      st.span.classList.add('is-revised');
    }
    st.g = tg;
    st.text = text;
    if (KHMER.test(text)) h.classList.add('km');
    if (reduceMotion()) { st.n = tg.length; st.span.textContent = text; return; }
    if (!st.timer) {
      st.timer = setInterval(() => {
        const rem = st.g.length - st.n;
        if (rem <= 0 || !st.span || !st.span.isConnected) { stopTyping(st); return; }
        st.n += Math.max(1, Math.ceil((rem * 32) / TYPE_MS));
        st.span.textContent = st.g.slice(0, st.n).join('');
      }, 32);
    }
  }
  function setSlotFinal(h, seg, animate) {
    const st = slotOf(h);
    stopTyping(st);
    Object.assign(st, { mode: 'done', key: '', span: null });
    const km = seg.lang === 'km' || KHMER.test(seg.text);
    h.className = `${h.dataset.base}${km ? ' km' : ''}`;
    if (km) h.setAttribute('lang', 'km'); else if (seg.lang === 'en') h.setAttribute('lang', 'en'); else h.removeAttribute('lang');
    h.innerHTML = esc(seg.text) || '<span class="up-muted">(no words)</span>';
    const box = slotBox(h);
    if (box) {
      box.dataset.state = 'done';
      box.dataset.filled = '1';
      if (animate) { box.classList.remove('is-settling'); void box.offsetWidth; box.classList.add('is-settling'); }
    }
  }

  // Which windows a run is decoding right now (its batch), with the draft text the model has so far
  function liveOf(r) {
    if (!r || r.stage !== 'transcribing') return null;
    const live = new Map();
    if (r.chunk && isNum(r.chunk.from)) for (let i = r.chunk.from - 1; i <= (r.chunk.to || r.chunk.from) - 1; i += 1) live.set(i, '');
    (r.drafts || []).forEach((d) => { if (d && isNum(d.i)) live.set(d.i, String(d.text || '')); });
    return live;
  }
  // A window without its final text: typing (in the batch), "In line", or — when that model has finished
  function paintHolder(h, r, i, live) {
    if (r.segments[i]) return; // final text is here (or about to be revealed)
    if (live && live.has(i)) {
      const d = live.get(i);
      if (d) typeDraft(h, d);
      else if (slotOf(h).mode !== 'draft') setSlotNote(h, 'live', 'Listening');
      return;
    }
    if (runFinished(r)) setSlotNote(h, 'none', '—');
    else setSlotNote(h, 'queued', 'In line');
  }

  function slotRow(it, i) {
    const c = it.chunks[i];
    const row = document.createElement('div');
    row.className = 'up-seg is-slot';
    row.dataset.i = String(i);
    row.innerHTML = `<button type="button" class="up-ts" data-t="${c.start}" aria-label="Play from ${fmt(c.start)}">${fmt(c.start)}<span class="up-ts-end">–${fmt(c.end)}</span></button>`
      + '<p class="up-seg-text" data-base="up-seg-text"></p><span class="up-lang"></span>'
      + `<span class="up-seg-mark" aria-hidden="true">${icon('check', 14)}</span>`;
    return row;
  }
  const rowHolder = (row) => row && row.querySelector('.up-seg-text');
  function fillRow(it, row, seg, animate) {
    setSlotFinal(rowHolder(row), seg, animate);
    const lang = row.querySelector('.up-lang');
    if (lang) lang.textContent = (seg.lang || '').toUpperCase();
  }

  // The transcript box of the shown run, as one row per chunk
  function buildSlots(it, arriving) {
    const box = it.el.transcript;
    const run = shownRun(it);
    if (!chunkMode(it) || !run) return [];
    box.querySelectorAll('.up-seg-skel, .up-seg-empty').forEach((n) => n.remove());
    const have = box.querySelectorAll('.up-seg[data-i]').length;
    const frag = document.createDocumentFragment();
    const made = [];
    for (let i = have; i < it.chunks.length; i += 1) {
      const row = slotRow(it, i);
      if (arriving) row.classList.add('is-arriving');
      if (run.segments[i]) fillRow(it, row, run.segments[i], false);
      frag.appendChild(row);
      made.push(row);
    }
    box.appendChild(frag);
    return made;
  }

  function cmpRow(it, i) {
    const c = it.chunks ? it.chunks[i] : it.cmp.times[i];
    const tr = document.createElement('tr');
    tr.dataset.i = String(i);
    tr.innerHTML = `<th scope="row" class="up-cmp-time"><button type="button" class="up-ts" data-t="${c.start}" aria-label="Play from ${fmt(c.start)}">${fmt(c.start)}${it.chunks ? `<span class="up-ts-end">–${fmt(c.end)}</span>` : ''}</button></th>`
      + it.runs.map((r) => `<td>${cmpPlaceholder(r)}</td>`).join('');
    it.cmp.rows[i] = tr;
    it.cmp.times[i] = { start: c.start, end: c.end };
    return tr;
  }
  function buildCmpRows(it, arriving) {
    if (!isMulti(it) || !chunkMode(it)) return [];
    const body = it.el.cmpBody;
    const made = [];
    for (let i = it.cmp.rows.length; i < it.chunks.length; i += 1) {
      const tr = cmpRow(it, i);
      if (arriving) tr.classList.add('is-arriving');
      it.runs.forEach((r, k) => { if (r.segments[i]) setSlotFinal(tr.children[k + 1].firstElementChild, r.segments[i], false); });
      body.insertBefore(tr, body.querySelector('.up-cmp-skelrow'));
      made.push(tr);
    }
    return made;
  }

  // Each poll: the rows in a batch type their drafts, the others wait "In line"
  function paintSlots(it) {
    if (!chunkMode(it)) return;
    const run = shownRun(it);
    if (run) {
      const live = liveOf(run);
      it.el.transcript.querySelectorAll('.up-seg.is-slot').forEach((row) => paintHolder(rowHolder(row), run, Number(row.dataset.i), live));
    }
    if (isMulti(it)) {
      it.runs.forEach((r, k) => {
        const live = liveOf(r);
        it.cmp.rows.forEach((tr, i) => { const td = tr.children[k + 1]; if (td && td.firstElementChild) paintHolder(td.firstElementChild, r, i, live); });
      });
    }
  }

  // Finals that arrive together are shown one after another, so the text reads as written row by row
  function scheduleReveal(it, fn, step) {
    if (it.quiet || reduceMotion()) { fn(); return; }
    const now = Date.now();
    it.revealAt = Math.max(now, it.revealAt || 0);
    const delay = it.revealAt - now;
    it.revealAt += step;
    if (delay <= 0) fn(); else setTimeout(fn, delay);
  }
  function keepRowInView(it, scroller, el, headH) {
    if (!scroller || scroller.hidden || !el || (it.player && !it.player.paused) || Date.now() - it.userScrollAt < 3000) return;
    const top = el.offsetTop - headH, bottom = el.offsetTop + el.offsetHeight;
    if (bottom > scroller.scrollTop + scroller.clientHeight - 8) scroller.scrollTop = Math.min(top - 8, bottom - scroller.clientHeight + 8);
    else if (top < scroller.scrollTop) scroller.scrollTop = Math.max(0, top - 8);
  }

  // Called when a poll first brings the chunks: the regions light up on the wave, the rows are made, and each
  // region's number flies down to become its row's time chip
  function onChunks(it, chunks) {
    it.chunks = chunks.map((c) => ({ start: Number(c.start) || 0, end: Number(c.end) || Number(c.start) || 0 }));
    it.el.transcript.querySelectorAll('.up-seg-skel').forEach((n) => n.remove());
    const rows = buildSlots(it, true).concat(buildCmpRows(it, true));
    const shown = rows.filter((r) => !r.closest('[hidden]'));
    rows.filter((r) => r.closest('[hidden]')).forEach((r) => r.classList.remove('is-arriving'));
    if (it.wave) {
      buildRegions(it, !it.quiet && !reduceMotion());
      requestAnimationFrame(() => handOff(it, shown));
    } else {
      // The wave is still loading (short files are converted and cut in the same moment): the rows wait for it
      it.pendingRows = shown;
      if (it.job && it.job.converted) loadPeaks(it);
      setTimeout(() => {
        if (it.pendingRows === shown) { it.pendingRows = null; handOff(it, shown); }
      }, 1600);
    }
  }

  // ── The whole recording as a scrollable waveform timeline: chunk regions, the chunk being scanned, a playhead ──
  // Bars are drawn on a canvas the size of the visible part only (it stays put while the track scrolls under it),
  // so hours of audio scroll as smoothly as a short clip.
  const WAVE_GAP = 3; // px per bar (2 px bar + 1 px gap)
  const ZOOMS = [6, 12, 24, 48, 96]; // px per second
  const ZOOM_DEFAULT = 24;
  const PEAKS_MAX = 4000;
  const FOLLOW_PAUSE_MS = 4000;
  const waveRun = (it) => it.runs.find((r) => r.stage === 'transcribing') || it.runs[0];
  const durationOf = (it) => (it.wave && it.wave.duration) || (it.job && (it.job.audio_seconds || (it.job.converted && it.job.converted.duration))) || 0;
  const viewW = (it) => Math.max(60, it.el.waveStage.clientWidth || 600);
  // The scale in use: the card's zoom, but never less than what fills the width (then it fits exactly)
  function pxps(it) {
    const dur = durationOf(it) || 1;
    const fit = viewW(it) / dur;
    if (it.zoom === 'fit') return fit;
    return Math.max(fit, Number(it.zoom) || ZOOM_DEFAULT);
  }
  const trackW = (it) => Math.max(viewW(it), Math.round((durationOf(it) || 1) * pxps(it)));

  async function loadPeaks(it, want) {
    if (!it.jobId || it.peaksBusy || !it.el) return;
    if (it.wave && !want) return;
    const n = Math.max(100, Math.min(PEAKS_MAX, Math.round((want || trackW(it)) / WAVE_GAP)));
    if (it.wave && it.wave.peaks.length >= n) return;
    it.peaksBusy = true;
    try {
      const r = await fetch(`/api/job/${encodeURIComponent(it.jobId)}/peaks?n=${n}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!Array.isArray(j.peaks) || !j.peaks.length) throw new Error('no peaks');
      // A soft curve, so quiet speech still shows next to the loud parts
      const peaks = j.peaks.map((p) => Math.sqrt(clamp01(p)));
      const first = !it.wave;
      it.wave = Object.assign(it.wave || {}, { peaks, duration: Number(j.duration) || durationOf(it) });
      it.peaksBusy = false;
      if (first) buildWave(it); else layoutWave(it);
      // the first answer was sized for the default scale; at that scale the whole file may need more detail
      if (first && peaks.length < Math.min(PEAKS_MAX, Math.round(trackW(it) / WAVE_GAP))) loadPeaks(it, trackW(it));
      return;
    } catch (e) {
      setTimeout(() => { it.peaksBusy = false; }, 1500); // not converted yet (404) or the network blinked: ask again later
    }
  }

  function buildWave(it) {
    const el = it.el;
    el.waveBox.hidden = false;
    el.waveBox.classList.toggle('is-growing', !it.quiet && !reduceMotion());
    const dur = durationOf(it);
    el.waveDur.textContent = dur ? fmt(dur) : '';
    if (!it.waveBound) bindWave(it);
    layoutWave(it);
    const pending = it.pendingRows;
    it.pendingRows = null;
    if (chunkMode(it)) buildRegions(it, Boolean(pending) && !it.quiet && !reduceMotion(), pending ? 520 : 0);
    paintWave(it);
    if (pending) requestAnimationFrame(() => handOff(it, pending, 520));
  }

  // Track width, region positions, playhead and canvas for the current zoom
  function layoutWave(it) {
    const el = it.el;
    if (!it.wave) return;
    const W = trackW(it);
    el.waveTrack.style.width = `${W}px`;
    const scroll = W > viewW(it) + 1;
    el.waveView.classList.toggle('is-scroll', scroll);
    el.waveMini.hidden = !scroll;
    if (chunkMode(it)) positionRegions(it);
    if (scroll && it.wave.peaks.length < Math.min(PEAKS_MAX, Math.round(W / WAVE_GAP) - 2)) loadPeaks(it, W);
    paintZoomButtons(it);
    drawWave(it);
    paintMini(it);
    paintPlayhead(it);
  }

  function waveColors(el) {
    const cs = getComputedStyle(el);
    const v = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
    return { muted: v('--text-muted', 'gray'), ink: v('--text', 'black'), accent: v('--accent', 'blue'), line: v('--border', 'gray') };
  }

  // Only the visible part (plus a margin) is drawn; the colour of a bar follows the state of its chunk
  function drawWave(it) {
    const el = it.el;
    if (!it.wave) return;
    it.waveRaf = 0;
    const cv = el.waveCanvas;
    const vw = viewW(it);
    const H = el.waveTrack.clientHeight || 84;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(vw * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(vw * dpr);
      cv.height = Math.round(H * dpr);
      cv.style.width = `${vw}px`;
      cv.style.height = `${H}px`;
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, H);
    const c = waveColors(el.waveBox);
    const sl = el.waveStage.scrollLeft;
    const W = trackW(it);
    const dur = durationOf(it) || 1;
    const ps = it.wave.peaks;
    const nb = Math.floor(W / WAVE_GAP);
    const mid = H / 2, half = H / 2 - 3;
    // the centre line
    ctx.globalAlpha = 1;
    ctx.fillStyle = c.line;
    ctx.fillRect(0, Math.round(mid), vw, 1);
    const states = waveStates(it);
    const b0 = Math.max(0, Math.floor(sl / WAVE_GAP) - 2), b1 = Math.min(nb, Math.ceil((sl + vw) / WAVE_GAP) + 2);
    let ci = 0;
    const ch = it.chunks || [];
    for (let b = b0; b < b1; b += 1) {
      const x = b * WAVE_GAP;
      const t = ((x + 1) / W) * dur;
      // peak for this bar: the loudest of the peaks it covers
      const a = Math.floor((b * ps.length) / nb), e = Math.max(a + 1, Math.floor(((b + 1) * ps.length) / nb));
      let p = 0;
      for (let k = a; k < e && k < ps.length; k += 1) if (ps[k] > p) p = ps[k];
      while (ci < ch.length && ch[ci].end < t) ci += 1;
      const inChunk = ci < ch.length && ch[ci].start <= t;
      const st = inChunk ? states[ci] : '';
      if (st === 'active') { ctx.fillStyle = c.accent; ctx.globalAlpha = 1; }
      else if (st === 'done') { ctx.fillStyle = c.ink; ctx.globalAlpha = 0.78; }
      else if (st === 'queued') { ctx.fillStyle = c.muted; ctx.globalAlpha = 0.72; }
      else { ctx.fillStyle = c.muted; ctx.globalAlpha = 0.3; }
      const h = Math.max(1, p * half);
      const px = x - sl;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(px, mid - h, 2, h * 2, 1); else ctx.rect(px, mid - h, 2, h * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  const scheduleDraw = (it) => { if (!it.waveRaf) it.waveRaf = requestAnimationFrame(() => { drawWave(it); paintMiniView(it); paintEdges(it); }); };

  // The chunks the model is decoding right now (0-based, inclusive): one, or a batch of several decoded together
  function liveRange(r) {
    if (!r || r.stage !== 'transcribing' || !r.chunk || !isNum(r.chunk.from)) return null;
    return [r.chunk.from - 1, (isNum(r.chunk.to) ? r.chunk.to : r.chunk.from) - 1];
  }
  const inRange = (lr, i) => !!lr && i >= lr[0] && i <= lr[1];
  function waveStates(it) {
    const r = waveRun(it), lr = liveRange(r);
    return (it.chunks || []).map((c, i) => (r && r.segments[i] ? 'done' : inRange(lr, i) ? 'active' : 'queued'));
  }

  // One rounded region per chunk, numbered; they light up one after another
  function buildRegions(it, lightUp, after) {
    const el = it.el;
    if (!it.wave || !chunkMode(it)) return;
    const stagger = Math.min(70, 600 / it.chunks.length);
    el.waveRegions.innerHTML = it.chunks.map((c, i) => `<button type="button" class="up-region${lightUp ? ' is-lighting' : ''}" data-i="${i}" data-state="queued"
        style="--d:${Math.round((after || 0) + i * stagger)}ms"
        aria-label="Chunk ${i + 1}, ${fmt(c.start)} to ${fmt(c.end)}. Play from here.">
        <span class="up-region-fill"></span><span class="up-region-scan"></span><span class="up-region-tag">${i + 1}</span></button>`).join('');
    positionRegions(it);
    el.waveLegend.textContent = `${it.chunks.length} chunk${it.chunks.length === 1 ? '' : 's'} of speech`;
    paintMini(it, true);
  }
  function positionRegions(it) {
    const s = pxps(it);
    it.el.waveRegions.querySelectorAll('.up-region').forEach((b) => {
      const c = it.chunks[Number(b.dataset.i)];
      const w = Math.max(4, (c.end - c.start) * s - 2);
      b.style.left = `${(c.start * s + 1).toFixed(1)}px`;
      b.style.width = `${w.toFixed(1)}px`;
      b.classList.toggle('is-narrow', w < 22);
    });
  }

  // Minimap: the whole recording, the chunks by state and the visible window (drag or click it to move)
  function paintMini(it, rebuild) {
    const el = it.el;
    if (!it.wave || el.waveMini.hidden) return;
    const dur = durationOf(it) || 1;
    if (rebuild || el.miniChunks.childElementCount !== (it.chunks || []).length) {
      el.miniChunks.innerHTML = (it.chunks || []).map((c, i) => `<i data-i="${i}" style="left:${((c.start / dur) * 100).toFixed(3)}%;width:${Math.max(0.2, ((c.end - c.start) / dur) * 100).toFixed(3)}%"></i>`).join('');
    }
    const states = waveStates(it);
    Array.from(el.miniChunks.children).forEach((x, i) => { if (x.dataset.state !== states[i]) x.dataset.state = states[i]; });
    paintMiniView(it);
  }
  function paintMiniView(it) {
    const el = it.el;
    if (el.waveMini.hidden) return;
    const W = trackW(it);
    el.miniView.style.left = `${((el.waveStage.scrollLeft / W) * 100).toFixed(3)}%`;
    el.miniView.style.width = `${((viewW(it) / W) * 100).toFixed(3)}%`;
  }
  function paintEdges(it) {
    const s = it.el.waveStage;
    it.el.waveView.classList.toggle('has-left', s.scrollLeft > 2);
    it.el.waveView.classList.toggle('has-right', s.scrollLeft + s.clientWidth < s.scrollWidth - 2);
  }
  function paintZoomButtons(it) {
    const el = it.el;
    const fitS = viewW(it) / (durationOf(it) || 1);
    const s = pxps(it);
    el.zoomOut.disabled = s <= fitS + 0.01;
    el.zoomIn.disabled = s >= ZOOMS[ZOOMS.length - 1] - 0.01;
    el.zoomFit.setAttribute('aria-pressed', String(s <= fitS + 0.01));
  }

  // Zoom keeping one moment of the recording under the same x (the pointer, or the middle of the view)
  function setZoom(it, z, anchorX) {
    const el = it.el;
    const s0 = pxps(it);
    const ax = anchorX == null ? viewW(it) / 2 : anchorX;
    const t = (el.waveStage.scrollLeft + ax) / s0;
    it.zoom = z;
    it.progUntil = Date.now() + 250; // the track changing width scrolls it: that is not the user taking over
    layoutWave(it);
    progScroll(it, t * pxps(it) - ax, false);
    scheduleDraw(it);
  }
  function zoomStep(it, dir) {
    const s = pxps(it);
    if (dir > 0) { const n = ZOOMS.find((z) => z > s + 0.01); setZoom(it, n || ZOOMS[ZOOMS.length - 1]); }
    else {
      const fitS = viewW(it) / (durationOf(it) || 1);
      const n = ZOOMS.slice().reverse().find((z) => z < s - 0.01);
      setZoom(it, n && n > fitS ? n : 'fit');
    }
  }

  // Scrolls the page makes itself do not count as the user taking over
  function progScroll(it, x, smooth) {
    const s = it.el.waveStage;
    const max = s.scrollWidth - s.clientWidth;
    const to = Math.max(0, Math.min(max, x));
    if (Math.abs(to - s.scrollLeft) < 1) return;
    it.progUntil = Date.now() + (smooth ? 700 : 120);
    s.scrollTo({ left: to, behavior: smooth && !reduceMotion() ? 'smooth' : 'auto' });
  }
  function pauseFollow(it) {
    it.followPausedUntil = Date.now() + FOLLOW_PAUSE_MS;
    paintFollowPill(it);
    clearTimeout(it.followTimer);
    it.followTimer = setTimeout(() => { paintFollowPill(it); followNow(it); }, FOLLOW_PAUSE_MS + 50);
  }
  const followPaused = (it) => (it.followPausedUntil || 0) > Date.now();
  function resumeFollow(it) { it.followPausedUntil = 0; clearTimeout(it.followTimer); paintFollowPill(it); followNow(it, true); }
  function paintFollowPill(it) {
    const busy = it.status === 'processing' || (it.player && !it.player.paused);
    it.el.waveFollow.hidden = !(followPaused(it) && busy && it.el.waveView.classList.contains('is-scroll'));
  }
  // Keep the chunk being scanned (or the playhead) in view, about 30% from the left
  function followNow(it, force) {
    const el = it.el;
    if (!it.wave || followPaused(it) || !el.waveView.classList.contains('is-scroll')) return;
    const s = pxps(it);
    const sl = el.waveStage.scrollLeft, vw = viewW(it);
    let x = null;
    if (it.player && !it.player.paused) x = (it.player.currentTime || 0) * s;
    else if (it.status === 'processing' && chunkMode(it)) {
      const i = waveStates(it).indexOf('active');
      if (i >= 0) x = it.chunks[i].start * s;
    }
    if (x == null) return;
    if (force || x < sl + vw * 0.08 || x > sl + vw * 0.8) progScroll(it, x - vw * 0.3, true);
  }

  function bindWave(it) {
    const el = it.el;
    const st = el.waveStage;
    it.waveBound = true;
    st.addEventListener('scroll', () => {
      if (Date.now() > (it.progUntil || 0)) pauseFollow(it); // the user scrolled (scrollbar, swipe, wheel)
      scheduleDraw(it);
    }, { passive: true });
    // Wheel: Ctrl/⌘ (and trackpad pinch) zooms around the pointer; a vertical wheel scrolls the timeline sideways,
    // except at either end, where the page scrolls on
    st.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const r = st.getBoundingClientRect();
        const fitS = viewW(it) / (durationOf(it) || 1);
        const next = Math.max(fitS, Math.min(ZOOMS[ZOOMS.length - 1], pxps(it) * Math.exp(-e.deltaY * 0.01)));
        setZoom(it, next <= fitS + 0.01 ? 'fit' : next, e.clientX - r.left);
        return;
      }
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || st.scrollWidth <= st.clientWidth + 1) return;
      const atStart = st.scrollLeft <= 0 && e.deltaY < 0;
      const atEnd = st.scrollLeft + st.clientWidth >= st.scrollWidth - 1 && e.deltaY > 0;
      if (atStart || atEnd) return;
      e.preventDefault();
      st.scrollLeft += e.deltaY;
    }, { passive: false });
    // Drag to pan with the mouse (a click without moving still plays the chunk)
    let drag = null;
    st.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || st.scrollWidth <= st.clientWidth + 1) return;
      drag = { x: e.clientX, sl: st.scrollLeft, moved: false, id: e.pointerId };
    });
    st.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) > 4) { drag.moved = true; st.setPointerCapture(e.pointerId); el.waveView.classList.add('is-dragging'); }
      if (drag.moved) st.scrollLeft = drag.sl - dx;
    });
    const end = (e) => {
      if (!drag) return;
      if (drag.moved) { it.dragJustEnded = Date.now(); el.waveView.classList.remove('is-dragging'); }
      drag = null;
    };
    st.addEventListener('pointerup', end);
    st.addEventListener('pointercancel', end);
    el.zoomIn.addEventListener('click', () => zoomStep(it, 1));
    el.zoomOut.addEventListener('click', () => zoomStep(it, -1));
    el.zoomFit.addEventListener('click', () => setZoom(it, 'fit'));
    el.waveFollow.addEventListener('click', () => resumeFollow(it));
    // Minimap: click or drag to move the view
    const jump = (clientX, center) => {
      const r = el.waveMini.getBoundingClientRect();
      const f = clamp01((clientX - r.left) / r.width);
      progScroll(it, f * trackW(it) - (center ? viewW(it) / 2 : 0), false);
      pauseFollow(it);
    };
    let mini = null;
    el.waveMini.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.waveMini.setPointerCapture(e.pointerId);
      const vr = el.miniView.getBoundingClientRect();
      mini = { off: e.clientX >= vr.left && e.clientX <= vr.right ? e.clientX - vr.left : null };
      if (mini.off == null) { jump(e.clientX, true); mini.off = el.miniView.getBoundingClientRect().width / 2; }
    });
    el.waveMini.addEventListener('pointermove', (e) => { if (mini) jump(e.clientX - mini.off, false); });
    const miniEnd = () => { mini = null; };
    el.waveMini.addEventListener('pointerup', miniEnd);
    el.waveMini.addEventListener('pointercancel', miniEnd);
    el.waveMini.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      progScroll(it, el.waveStage.scrollLeft + (e.key === 'ArrowRight' ? 1 : -1) * viewW(it) * 0.5, true);
      pauseFollow(it);
    });
    if (window.ResizeObserver) {
      let tm = 0;
      it.waveRO = new ResizeObserver(() => { clearTimeout(tm); tm = setTimeout(() => { if (it.wave && st.isConnected) layoutWave(it); }, 120); });
      it.waveRO.observe(st);
    }
    // the theme changes the colours the canvas reads
    if (window.MutationObserver) new MutationObserver(() => scheduleDraw(it)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  // Each poll: region states, the scan line of the chunk being transcribed, the head line, follow
  function paintWave(it) {
    const el = it.el;
    if (!el) return;
    if (!it.wave) {
      el.waveBox.hidden = true;
      if (it.job && it.job.converted && it.jobId) loadPeaks(it);
      return;
    }
    el.waveBox.hidden = false;
    if (!chunkMode(it)) { el.waveLegend.textContent = it.status === 'processing' ? 'Finding speech…' : ''; return; }
    const r = waveRun(it);
    const running = it.status === 'processing' && r && r.stage === 'transcribing';
    const lr = running ? liveRange(r) : null;
    const live = lr ? lr[0] : -1;
    const N = it.chunks.length;
    let changed = false;
    el.waveRegions.querySelectorAll('.up-region').forEach((b) => {
      const i = Number(b.dataset.i);
      const state = r && r.segments[i] ? 'done' : inRange(lr, i) ? 'active' : 'queued';
      if (b.dataset.state !== state) {
        changed = true;
        b.dataset.state = state;
        const tag = b.querySelector('.up-region-tag');
        tag.innerHTML = state === 'done' ? icon('check', 10) : String(i + 1);
      }
      if (state === 'active') {
        // How far into this chunk the model is: the run's progress counts whole chunks plus the part in flight;
        // with no finer progress yet, the scan line sweeps on its own
        // (a batch is decoded together: its chunks share one position)
        const within = clamp01(((r.progress || 0) * N - lr[0]) / (lr[1] - lr[0] + 1));
        b.style.setProperty('--p', within.toFixed(3));
        b.classList.toggle('is-sweep', within < 0.02);
      } else b.classList.remove('is-sweep');
    });
    if (changed) { scheduleDraw(it); paintMini(it); }
    const done = r ? r.segments.length : 0;
    let legend = `${N} chunk${N === 1 ? '' : 's'} of speech`;
    if (running && live >= 0) legend = `${isMulti(it) ? `${modelName(r.key)} · ` : ''}${lr[1] > lr[0] ? `chunks ${lr[0] + 1}–${lr[1] + 1}` : `chunk ${live + 1}`} of ${N} · ${Math.min(done, N)} done`;
    else if (it.status === 'processing' && done < N) legend = `${done} of ${N} chunks done`;
    if (el.waveLegend.textContent !== legend) el.waveLegend.textContent = legend;
    paintFollowPill(it);
    // keep the row being written in view, unless the user scrolled the list; the wave follows the scan
    if (running && live >= 0 && live !== it.waveLive) {
      it.waveLive = live;
      const row = it.el.transcript.querySelector(`.up-seg[data-i="${live}"]`);
      if (row && !it.el.transcript.hidden) keepRowInView(it, it.el.transcript, row, 0);
      if (isMulti(it) && it.cmp.rows[live]) keepRowInView(it, it.el.cmp, it.cmp.rows[live], it.el.cmpHead.offsetHeight || 0);
      followNow(it, true);
    }
  }

  // Playback: a playhead moves over the wave; only while playing is the playing chunk emphasised
  function paintPlayhead(it) {
    const el = it.el;
    if (!it.wave || !it.player) { if (el) el.wavePlayhead.hidden = true; return; }
    const t = it.player.currentTime || 0;
    const playing = !it.player.paused;
    const on = playing || t > 0;
    el.wavePlayhead.hidden = !on;
    if (on) el.wavePlayhead.style.transform = `translateX(${(t * pxps(it)).toFixed(1)}px)`;
    const cur = playing ? it.curSeg : -1;
    el.waveRegions.querySelectorAll('.up-region.is-playing').forEach((b) => { if (Number(b.dataset.i) !== cur) b.classList.remove('is-playing'); });
    if (cur >= 0) { const b = el.waveRegions.querySelector(`.up-region[data-i="${cur}"]`); if (b) b.classList.add('is-playing'); }
    if (playing) followNow(it);
  }
  // A seek (a row, a sentence, the player's bar) brings the playhead into view when it is outside
  function revealPlayhead(it) {
    if (!it.wave || !it.player || followPaused(it) || !it.el.waveView.classList.contains('is-scroll')) return;
    const x = (it.player.currentTime || 0) * pxps(it);
    const sl = it.el.waveStage.scrollLeft, vw = viewW(it);
    if (x < sl + vw * 0.05 || x > sl + vw * 0.9) progScroll(it, x - vw * 0.3, true);
  }
  function followPlayback(it) {
    if (it.playRaf) return;
    const loop = () => {
      it.playRaf = 0;
      paintPlayhead(it);
      if (!it.player || it.player.paused) { paintFollowPill(it); return; }
      it.playRaf = requestAnimationFrame(loop);
    };
    it.playRaf = requestAnimationFrame(loop);
  }

  // The chunks arrive: regions light up on the wave, then each number flies down and becomes its row's time chip
  function handOff(it, rows, after) {
    const done = () => rows.forEach((r) => r.classList.remove('is-arriving'));
    const regions = it.el.waveRegions;
    if (!rows.length || !it.wave || it.el.waveBox.hidden || reduceMotion() || it.quiet || rows.length > 60 || document.hidden) {
      setTimeout(done, it.quiet || reduceMotion() ? 0 : 200);
      return;
    }
    const n = rows.length;
    const light = (after || 0) + Math.min(70, 600 / n) * n + 260; // wait until the regions have lit up
    const stagger = Math.min(55, 360 / n);
    const vh = window.innerHeight;
    setTimeout(() => {
      rows.forEach((row, k) => {
        const i = Number(row.dataset.i);
        const tag = regions.querySelector(`.up-region[data-i="${i}"] .up-region-tag`);
        const target = row.querySelector('.up-ts');
        const scroller = row.closest('.up-transcript, .up-cmp');
        const land = () => row.classList.remove('is-arriving');
        if (!tag || !target) { setTimeout(land, k * stagger); return; }
        const a = tag.getBoundingClientRect();
        const t = target.getBoundingClientRect();
        const s = scroller ? scroller.getBoundingClientRect() : t;
        const sr = it.el.waveStage.getBoundingClientRect();
        const visible = t.width && a.width && t.bottom > Math.max(0, s.top) && t.top < Math.min(vh, s.bottom) && a.bottom > 0 && a.top < vh
          && a.left >= sr.left - 2 && a.right <= sr.right + 2; // a number scrolled out of the timeline does not fly
        if (!visible) { setTimeout(land, 120 + k * stagger); return; }
        const fly = document.createElement('div');
        fly.className = 'up-fly';
        fly.textContent = tag.textContent;
        Object.assign(fly.style, { left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${a.height}px` });
        document.body.appendChild(fly);
        // the number keeps its size (no stretched text): it travels to the chip's left edge and fades into it
        const dx = t.left + 4 - a.left, dy = t.top + (t.height - a.height) / 2 - a.top;
        const anim = fly.animate([
          { transform: 'translate(0, 0)', opacity: 1 },
          { transform: `translate(${dx * 0.45}px, ${dy * 0.5}px) scale(1.35)`, opacity: 1, offset: 0.5 },
          { transform: `translate(${dx}px, ${dy}px)`, opacity: 0 },
        ], { duration: 640, delay: k * stagger, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'forwards' });
        const end = () => { fly.remove(); land(); };
        anim.onfinish = end;
        anim.oncancel = end;
        setTimeout(land, 560 + k * stagger);
      });
    }, light);
  }

  // ── Full text: the finished transcript as one flowing document, sentences still play on click ──
  let sessionTextView = null; // an explicit "Full text" / "Lines" choice, kept for this session only
  const isFinished = (it) => ['done', 'error', 'cancelled'].includes(it.status);
  function docParas(it, r) {
    const paras = [];
    let cur = null, prev = null;
    r.segments.forEach((seg, i) => {
      const text = String(seg.text || '').trim();
      if (!text) return;
      const c = (it.chunks && it.chunks[i]) || seg;
      const lang = seg.lang || (KHMER.test(text) ? 'km' : 'en');
      // a longer pause or a change of language starts a new paragraph
      if (!cur || (prev && c.start - prev.end >= 2) || cur.lang !== lang) { cur = { lang, parts: [] }; paras.push(cur); }
      cur.parts.push({ i, t: c.start, text });
      prev = c;
    });
    return paras;
  }
  function paintDoc(it) {
    const el = it.el;
    const multi = isMulti(it);
    if (multi && (!it.runs[it.docSel] || !it.runs[it.docSel].segments.length)) {
      const k = it.runs.findIndex((r) => r.segments.length);
      it.docSel = k >= 0 ? k : 0;
    }
    const k = multi ? it.docSel : 0;
    const r = it.runs[k];
    const key = `${k}|${it.runs.map((x) => `${x.key}:${x.segments.length}`).join(',')}`;
    if (el.plain.dataset.key === key) return;
    el.plain.dataset.key = key;
    const text = plainText(r.segments);
    const paras = docParas(it, r);
    const words = paras.reduce((a, p) => a + p.parts.length, 0);
    el.plain.innerHTML = `
      <div class="up-doc-head">
        ${multi ? `<div class="segmented up-doc-models" role="radiogroup" aria-label="Model">${it.runs.map((x, j) => `<button type="button" role="radio" data-doc-k="${j}" aria-checked="${j === k}" tabindex="${j === k ? 0 : -1}"${x.segments.length ? '' : ' disabled'}>${icon(modelIcon(x.key), 14)}${esc(modelName(x.key))}</button>`).join('')}</div>` : ''}
        <span class="up-plain-count">${text.length.toLocaleString()} characters · ${words} sentence${words === 1 ? '' : 's'}</span>
        <button type="button" class="btn btn-primary btn-sm" data-plain-copy="${k}">${icon('copy', 15)}Copy text</button>
      </div>
      <article class="up-doc" aria-label="${esc(`Full text${multi ? ` by ${modelName(r.key)}` : ''}`)}" tabindex="0">
        ${paras.length ? paras.map((p) => `<p class="up-doc-p${p.lang === 'km' ? ' km' : ''}" lang="${p.lang === 'km' ? 'km' : 'en'}">${p.parts.map((s) => `<span class="up-doc-seg" data-i="${s.i}" data-t="${s.t}" title="Play from ${fmt(s.t)}">${esc(s.text)}</span>`).join(' ')}</p>`).join('')
          : '<p class="up-muted">(no words)</p>'}
      </article>`;
    highlight(it, true);
  }

  // ── Plain text: the whole transcript as one paragraph to copy ──
  const plainText = (segs) => segs.map((s) => String(s.text || '').trim()).filter(Boolean).join(' ');
  // Finished: "Full text" (the default) or "Lines"; while running it is always the lines, since they animate
  function paintTextView(it) {
    const el = it.el;
    const can = isFinished(it) && hasText(it);
    el.textView.hidden = !can;
    const full = can && (sessionTextView || 'full') === 'full';
    el.textView.querySelectorAll('[role=radio]').forEach((b) => {
      const on = b.dataset.tv === (full ? 'full' : 'lines');
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    el.plain.hidden = !full;
    el.segCount.hidden = full; // the document has its own count
    el.results.classList.toggle('is-plain', full);
    if (full) {
      el.cmp.hidden = true;
      el.tabs.hidden = true;
      el.tabAlert.hidden = true;
      el.transcript.hidden = true;
      el.view.hidden = true;
      paintDoc(it);
    } else if (el.results.dataset.wasPlain === '1') {
      // back to the lines: the views the full text had covered come back as they were
      el.view.hidden = !isMulti(it);
      setView(it, isMulti(it) ? it.view : 'one');
    }
    el.results.dataset.wasPlain = full ? '1' : '';
  }
  function copyPlain(it, k) {
    const r = it.runs[k] || it.runs[0];
    const text = plainText(r.segments);
    copyText(text, `Copied ${text.length.toLocaleString()} characters`);
  }

  // ── Screen-reader announcements ──
  let announceTimer = 0;
  function announce(text) {
    if (!ui.live) return;
    clearTimeout(announceTimer);
    ui.live.textContent = '';
    announceTimer = setTimeout(() => { ui.live.textContent = text; }, 60);
  }

  // Leaving the page would stop the upload, so the browser asks first
  window.addEventListener('beforeunload', (e) => {
    if (!items.some((it) => it.status === 'uploading') && rec.state !== 'recording') return undefined;
    e.preventDefault();
    e.returnValue = 'A file is still uploading. Leaving now stops it.';
    return e.returnValue;
  });

  // ── Init ──
  function init() {
    root = document.getElementById('panel-file');
    if (!root) return;
    renderPanel();
    window.addEventListener('app:info', () => items.forEach((it) => { if (isMulti(it)) paintRunNames(it); }));
    window.addEventListener('app:open-job', (e) => openJob(e && e.detail && e.detail.id));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
