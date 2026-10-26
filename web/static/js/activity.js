/* Activity: every job the server holds, from every tab and device (GET /api/jobs). Running / Waiting / Finished rows
   with an animated stage chip, the overall bar, a mini list per model and an expandable log. Actions: Stop (two
   steps), Retry a failed model or try another one, Run again (restart), Open (window event `app:open-job` {id}, then
   the file panel shows it as a card), Clear finished. Also keeps the sidebar badge (running + waiting) up to date. */
(() => {
  'use strict';
  const { $, $$, esc, fmt, icon } = App;
  const root = $('#actRoot'), slotsEl = $('#actSlots'), clearBtn = $('#actClear'), sr = $('#actSr');
  if (!root) return;

  const FIN = new Set(['done', 'error', 'cancelled']);
  const stageOf = (j) => j.stage || j.status || 'queued';
  const isFin = (j) => FIN.has(stageOf(j));
  const STAGE = {
    queued: ['Waiting', 'is-queued'], probing: ['Reading the file', 'is-run'], converting: ['Converting', 'is-run'],
    detecting: ['Finding speech', 'is-run'], transcribing: ['Transcribing', 'is-run'], done: ['Done', 'is-done'],
    error: ['Failed', 'is-error'], cancelled: ['Stopped', 'is-stopped'],
  };
  const RUN = { waiting: 'Waiting', loading: 'Loading', transcribing: 'Transcribing', done: 'Done', error: 'Failed', cancelled: 'Stopped' };
  const FAIL = { gemini_quota: 'Daily limit used up', gemini_rate: 'Rate limit', gemini_auth: 'API key rejected', memory: 'Not enough memory', gemini: 'Gemini error', internal: 'Failed', cancelled: 'Stopped' };
  const modelName = (k) => App.modelShort(k) || String(k || '');
  const modelIcon = (k) => App.modelIcon?.(k) || 'wave';
  const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const num = (x) => typeof x === 'number' && isFinite(x);
  const dur = (s) => (s < 60 ? `${Math.max(1, Math.ceil(s))} s` : fmt(s));
  function ago(t) {
    if (!num(t)) return '';
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 10) return 'just now';
    if (s < 60) return `${Math.floor(s)} s ago`;
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(t * 1000).toLocaleDateString();
  }
  const clock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function resetsIn(at) {
    const left = Math.round(Number(at) - Date.now() / 1000);
    if (!(left > 0)) return 'The limit should have reset by now';
    if (left < 60) return 'Resets in under a minute';
    const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60);
    return `Resets in ${h ? `${h} h ` : ''}${m} min`;
  }
  function say(text) { if (sr) sr.textContent = sr.textContent === text ? text + ' ' : text; }

  // ───────────────────────────── animated stage glyphs (pure CSS; still under reduced motion)
  function glyph(stage) {
    switch (stage) {
      case 'queued': return '<span class="act-g g-queue" aria-hidden="true"><i></i><i></i><i></i></span>';
      case 'probing': return `<span class="act-g g-scan" aria-hidden="true">${icon('search', 13)}</span>`;
      case 'converting': return `<span class="act-g g-convert" aria-hidden="true">${icon('refresh', 13)}</span>`;
      case 'detecting': return '<span class="act-g g-bars" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
      case 'transcribing': return '<span class="act-g g-type" aria-hidden="true"><i></i><i></i><i></i></span>';
      case 'done': return `<span class="act-g g-done" aria-hidden="true">${App.successCheck(13)}</span>`;
      case 'error': return `<span class="act-g g-error" aria-hidden="true">${icon('alert', 13)}</span>`;
      default: return `<span class="act-g g-stop" aria-hidden="true">${icon('stop', 12)}</span>`;
    }
  }
  const chip = (stage, label) => { const [text, tone] = STAGE[stage] || [stage, 'is-run']; return `<span class="act-chip ${tone}">${glyph(stage)}<span>${esc(label || text)}</span></span>`; };

  // ───────────────────────────── state + polling (1.5 s while the panel is visible, 5 s otherwise, silent)
  let data = null, supported = true, timer = null, polling = false, rendered = false;
  const rows = new Map();  // job id -> {el, job, sig: {...}, expanded, armed, busy, log}
  const visible = () => App.panel === 'activity' && !document.hidden;
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(poll, ms ?? (!supported ? 30000 : visible() ? 1500 : document.hidden ? 15000 : 5000));
  }
  let again = false;  // an action asked for a fresh list while a poll was in flight
  async function poll() {
    if (polling) { again = true; return; }
    polling = true;
    again = false;
    clearTimeout(timer);
    try {
      const r = await fetch('/api/jobs', { cache: 'no-store' });
      if (r.status === 404 || r.status === 405) { supported = false; data = null; }
      else if (r.ok) { supported = true; data = await r.json(); }
    } catch { /* offline: the status pill and its toast already say so */ }
    finally {
      polling = false;
      try {
        paintBadge();
        if (visible()) { render(); refreshLogs(); }
      } catch (e) { console.error(e); }  // never stop polling over one bad paint
      schedule(again ? 0 : undefined);
    }
  }
  const soon = () => schedule(150);
  window.addEventListener('app:panel', (e) => {
    if (e.detail.panel === 'activity') { render(); poll(); }
    else closeAltMenu(false);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('app:info', () => { if (visible()) render(); });  // model names arrive with /api/info

  // ───────────────────────────── the sidebar badge (and a dot on the menu button on narrow screens)
  function paintBadge() {
    const jobs = data?.jobs || [];
    const running = jobs.filter((j) => !isFin(j) && stageOf(j) !== 'queued').length, waiting = jobs.filter((j) => stageOf(j) === 'queued').length;
    const n = running + waiting, b = $('#navActivityBadge');
    if (b) {
      b.hidden = !n;
      const html = n ? `<span aria-hidden="true">${n}</span><span class="sr-only">, ${running} running${waiting ? `, ${waiting} waiting` : ''}</span>` : '';
      if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
      b.classList.toggle('is-live', running > 0);
    }
    $('#menuBtn')?.classList.toggle('has-activity', n > 0);
  }

  // ───────────────────────────── layout: slots line, sections, empty state
  const SECTIONS = [['running', 'Running'], ['waiting', 'Waiting'], ['finished', 'Finished']];
  function skeleton() {
    root.innerHTML = SECTIONS.map(([k, title]) => `
      <section class="act-section" data-sec="${k}" aria-labelledby="act-h-${k}" hidden>
        <h2 class="act-sec-title" id="act-h-${k}">${title}<span class="act-count"></span></h2>
        <div class="act-list" role="list"></div>
      </section>`).join('') + `
      <div class="empty-state flat-card act-empty" hidden>
        <svg class="act-illus" viewBox="0 0 120 84" width="120" height="84" aria-hidden="true">
          <rect class="ill-card ill-back" x="22" y="6" width="76" height="22" rx="7"/>
          <rect class="ill-card ill-mid" x="14" y="22" width="92" height="26" rx="8"/>
          <rect class="ill-card ill-front" x="6" y="42" width="108" height="34" rx="9"/>
          <path class="ill-wave" d="M20 59h4M28 54v10M34 50v18M40 55v8M46 52v14M52 57v4"/>
          <rect class="ill-line" x="62" y="53" width="38" height="4" rx="2"/>
          <rect class="ill-line ill-short" x="62" y="61" width="24" height="4" rx="2"/>
        </svg>
        <strong>Nothing is running</strong>
        <span>Files you transcribe, here or from another tab or device, show up here while they run, and for a while after.</span>
        <a class="btn btn-secondary btn-sm" href="#file">${icon('upload', 15)}Transcribe a file</a>
      </div>
      <div class="alert-box warning act-unsupported" hidden>${icon('alert-triangle', 16)}<span>This server does not list its jobs yet. Restart it with the latest <code>web/server.py</code> to see them here.</span></div>`;
  }
  skeleton();
  root.querySelector('.act-empty a').addEventListener('click', (e) => { e.preventDefault(); history.pushState(null, '', '#file'); App.setPanel('file'); });

  function paintSlots(jobs) {
    const s = data?.slots || {}, max = num(s.max) ? s.max : 2, running = num(s.running) ? s.running : jobs.filter((j) => !isFin(j) && stageOf(j) !== 'queued').length;
    const waiting = jobs.filter((j) => stageOf(j) === 'queued').length;
    const boxes = Array.from({ length: Math.min(max, 6) }, (_, i) => `<i class="act-slot${i < running ? ' is-busy' : ''}"></i>`).join('');
    const text = `<b>${running}</b> of ${max} slot${max === 1 ? '' : 's'} busy${waiting ? ` · <b>${waiting}</b> waiting` : ''}`;
    const html = `<span class="act-slot-boxes" aria-hidden="true">${boxes}</span><span>${text}</span>`
      + `<span class="act-slot-note">The server transcribes ${max} file${max === 1 ? '' : 's'} at a time; the rest wait in line.</span>`;
    if (slotsEl.dataset.html !== html) { slotsEl.innerHTML = html; slotsEl.dataset.html = html; }
    slotsEl.hidden = !supported || !data;
  }

  function render() {
    if (!visible() && rendered) return;
    rendered = true;
    root.removeAttribute('aria-busy');
    const jobs = data?.jobs || [];
    $('.act-unsupported', root).hidden = supported;
    paintSlots(jobs);
    const groups = {
      running: jobs.filter((j) => !isFin(j) && stageOf(j) !== 'queued').sort((a, b) => (a.created || 0) - (b.created || 0)),
      waiting: jobs.filter((j) => stageOf(j) === 'queued').sort((a, b) => (a.queue_position ?? 1e9) - (b.queue_position ?? 1e9)),
      finished: jobs.filter(isFin).sort((a, b) => (b.created || 0) - (a.created || 0)),
    };
    const seen = new Set();
    for (const [k] of SECTIONS) {
      const sec = $(`[data-sec=${k}]`, root), list = $('.act-list', sec), items = groups[k];
      sec.hidden = !items.length;
      $('.act-count', sec).textContent = items.length ? String(items.length) : '';
      items.forEach((j, i) => {
        seen.add(j.id);
        let row = rows.get(j.id);
        if (!row) { row = makeRow(j); rows.set(j.id, row); }
        row.job = j;
        paintRow(row);
        if (list.children[i] !== row.el) list.insertBefore(row.el, list.children[i] || null);  // moved: it animates in again
      });
    }
    for (const [id, row] of rows) {  // gone from the server (forgotten, cleared elsewhere): fade out
      if (seen.has(id) || row.leaving) continue;
      row.leaving = true;
      row.el.classList.add('is-leaving');
      setTimeout(() => { row.el.remove(); rows.delete(id); }, 220);
    }
    $('.act-empty', root).hidden = !supported || !data || jobs.length > 0;
    clearBtn.disabled = !groups.finished.length || clearBtn.dataset.busy === '1';
    clearBtn.hidden = !supported;
  }

  // ───────────────────────────── one job row
  function makeRow(j) {
    const el = document.createElement('article');
    el.className = 'act-row';
    el.setAttribute('role', 'listitem');
    el.dataset.id = j.id;
    const logId = `act-log-${String(j.id).replace(/[^\w-]/g, '')}`;
    el.innerHTML = `
      <div class="act-main">
        <span class="act-type" aria-hidden="true"></span>
        <div class="act-title"><h3 class="act-name"></h3><p class="act-meta"></p></div>
        <span class="act-stage"></span>
        <div class="act-actions"></div>
      </div>
      <div class="act-prog"></div>
      <ul class="act-runs" role="list"></ul>
      <div class="act-log" id="${logId}" hidden></div>`;
    const row = { el, job: j, sig: {}, expanded: false, armed: false, busy: null, log: null, logId };
    el.addEventListener('click', (e) => onRowClick(row, e));
    el.addEventListener('focusout', (e) => {
      const b = e.target.closest?.('[data-act=stop]');
      // Chrome also fires focusout when a repaint replaces the focused button (part() then focuses the new one):
      // decide after the repaint, from where focus really ended up, or the armed "Click to stop" disarms itself
      if (b && row.armed) setTimeout(() => { if (row.armed && !el.contains(document.activeElement)) disarm(row); }, 0);
    });
    return row;
  }
  // Re-render a part only when what it shows changed; keep focus on the same control
  function part(row, key, el, sig, html) {
    if (row.sig[key] === sig) return false;
    row.sig[key] = sig;
    const act = el.contains(document.activeElement) ? document.activeElement : null;
    const again = act && (act.dataset.act ? `[data-act="${act.dataset.act}"]${act.dataset.k ? `[data-k="${act.dataset.k}"]` : ''}` : null);
    el.innerHTML = html;
    if (again) el.querySelector(again)?.focus({ preventScroll: true });
    return true;
  }
  function typeOf(j) {
    if (j.source === 'sample') return ['flask', 'Test clip'];
    const kind = j.media?.kind || (/\.(mp4|mov|mkv|webm|avi|m4v|wmv|flv|3gp|mpg|mpeg|ts)$/i.test(j.name || '') ? 'video' : 'audio');
    return kind === 'video' ? ['video', 'Video'] : ['audio', 'Audio'];
  }
  function paintRow(row) {
    const j = row.job, stage = stageOf(j), q = (sel) => row.el.querySelector(sel);
    row.el.dataset.stage = stage;
    const [ic, typeLabel] = typeOf(j);
    part(row, 'type', q('.act-type'), ic, icon(ic, 18));
    const name = j.name || j.media?.name || 'Untitled file';
    q('.act-name').textContent = name;
    q('.act-name').title = name;
    const meta = [typeLabel, num(j.size) ? App.fmtBytes(j.size) : null, num(j.media?.duration) ? fmt(j.media.duration) : null, ago(j.created)].filter(Boolean);
    if (stage === 'queued' && num(j.queue_position)) meta.push(`${ordinal(j.queue_position)} in line`);
    q('.act-meta').textContent = meta.join(' · ');
    part(row, 'stage', q('.act-stage'), stage, chip(stage));
    paintActions(row);
    paintProgress(row);
    paintRuns(row);
    q('.act-log').hidden = !row.expanded;
  }
  function paintActions(row) {
    const j = row.job, stage = stageOf(j), fin = isFin(j), busy = row.busy;
    const spin = '<span class="spinner-sm" aria-hidden="true"></span>';
    const sig = [stage, fin, j.can_restart, row.armed, busy, row.expanded].join('|');
    let html = '';
    if (!fin) {
      html += row.armed
        ? `<button type="button" class="btn btn-danger btn-sm" data-act="stop" aria-label="Click again to stop ${esc(j.name || 'this job')}">${busy === 'stop' ? spin : icon('stop', 13)}Click to stop</button>`
        : `<button type="button" class="btn btn-quiet btn-sm" data-act="stop"${busy ? ' disabled' : ''}>${icon('stop', 13)}Stop</button>`;
    } else if (j.can_restart) {
      html += `<button type="button" class="btn btn-secondary btn-sm" data-act="restart"${busy ? ' disabled' : ''}>${busy === 'restart' ? spin : icon('refresh', 14)}Run again</button>`;
    }
    html += `<button type="button" class="btn btn-quiet btn-sm" data-act="open" title="Show it in Transcribe a file">${icon('arrow-up-right', 14)}Open</button>`;
    html += `<button type="button" class="icon-btn is-quiet is-sm act-toggle" data-act="log" aria-expanded="${row.expanded}" aria-controls="${row.logId}" aria-label="${row.expanded ? 'Hide' : 'Show'} the log">${icon('chevron', 16)}</button>`;
    part(row, 'actions', row.el.querySelector('.act-actions'), sig, html);
  }
  function stageLine(j) {
    const stage = stageOf(j), d = j.detail || {};
    if (stage === 'queued') {
      const pos = num(j.queue_position) ? `${ordinal(j.queue_position)} in line` : 'Waiting for a free slot';
      const ahead = (j.ahead || []).map((a) => a.name).filter(Boolean);
      return ahead.length ? `${pos}, after ${ahead.slice(0, 2).join(', ')}${ahead.length > 2 ? ` and ${ahead.length - 2} more` : ''}` : pos;
    }
    if (stage === 'converting' && num(d.done_s)) return `${fmt(d.done_s)}${num(d.total_s) ? ` of ${fmt(d.total_s)}` : ''} converted${num(d.speed) ? ` · ${Math.round(d.speed)}× real time` : ''}`;
    if (stage === 'detecting' && num(d.block)) return `Block ${d.block} of ${d.blocks ?? '?'}${num(d.speech_s) ? ` · ${fmt(d.speech_s)} of speech so far` : ''}`;
    return j.message || STAGE[stage]?.[0] || stage;
  }
  function paintProgress(row) {
    const j = row.job, stage = stageOf(j), el = row.el.querySelector('.act-prog');
    if (isFin(j)) {
      let text;
      if (stage === 'done') {
        const runs = j.runs || [], ok = runs.filter((r) => r.stage === 'done').length;
        text = `Finished${num(j.elapsed) ? ` in ${dur(j.elapsed)}` : ''}${runs.length > 1 ? ` · ${ok} of ${runs.length} models` : ''}${num(j.audio_seconds) ? ` · ${fmt(j.audio_seconds)} of audio` : ''}`;
      } else if (stage === 'cancelled') text = 'Stopped before it finished.';
      else text = j.error || 'Something went wrong.';
      part(row, 'prog', el, 'fin|' + text, `<p class="act-line${stage === 'error' ? ' is-error' : ''}"></p>`);
      el.firstElementChild.textContent = text;
      return;
    }
    if (stage === 'queued') {  // waiting is not progress: no bar, just the place in line (the chip's dots move)
      part(row, 'prog', el, 'queued', '<p class="act-line"><span class="act-line-text"></span><span class="act-eta"></span></p>');
      el.querySelector('.act-line-text').textContent = stageLine(j);
      return;
    }
    const indet = !num(j.progress);
    part(row, 'prog', el, 'run|' + indet, `
      <div class="act-bar-row">
        <div class="progress${indet ? ' is-indeterminate' : ''}" role="progressbar" aria-label="Overall progress" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar${indet ? '' : ' is-active'}"></div></div>
        <span class="act-pct"></span>
      </div>
      <p class="act-line"><span class="act-line-text"></span><span class="act-eta"></span></p>`);
    const p = Math.max(0, Math.min(1, Number(j.progress) || 0));
    const bar = el.querySelector('.progress-bar');
    if (!indet) { bar.style.width = Math.max(2, p * 100) + '%'; el.querySelector('.progress').setAttribute('aria-valuenow', String(Math.round(p * 100))); }
    el.querySelector('.act-pct').textContent = indet ? '' : Math.round(p * 100) + '%';
    el.querySelector('.act-line-text').textContent = stageLine(j);
    el.querySelector('.act-eta').textContent = num(j.eta) && j.eta > 1 ? ` · about ${dur(j.eta)} left` : '';
  }
  const canRetry = (j, r) => r && (r.stage === 'error' || (r.stage === 'cancelled' && stageOf(j) !== 'cancelled'));
  function runLine(r) {
    if (r.stage === 'transcribing' && r.chunk && num(r.chunk.from)) {
      const c = r.chunk;
      return `${c.from === c.to ? c.from : `${c.from}–${c.to}`} of ${c.of}${num(c.start) && num(c.end) ? ` · ${fmt(c.start)}–${fmt(c.end)}` : ''}`;
    }
    if (r.stage === 'done') return num(r.elapsed) ? `${dur(r.elapsed)}` : '';
    if (r.stage === 'error' || r.stage === 'cancelled') return '';
    return r.message && r.stage !== 'transcribing' && !/^loading the model$/i.test(r.message) ? r.message : '';
  }
  function paintRuns(row) {
    const j = row.job, runs = Array.isArray(j.runs) ? j.runs : [], list = row.el.querySelector('.act-runs');
    list.hidden = !runs.length || (stageOf(j) === 'queued');
    if (list.hidden) return;
    if (altMenu && altMenu.row === row) return;  // keep the trigger of an open "Try another model" menu in place
    while (list.children.length > runs.length) list.lastElementChild.remove();
    runs.forEach((r, k) => {
      let li = list.children[k];
      if (!li) {
        li = document.createElement('li');
        li.className = 'act-run';
        li.innerHTML = '<div class="act-run-head"></div><div class="progress act-run-bar" aria-hidden="true"><div class="progress-bar"></div></div><div class="act-run-fail"></div>';
        list.appendChild(li);
      }
      li.dataset.stage = r.stage;
      const fail = r.stage === 'error' || r.stage === 'cancelled';
      const quiet = r.stage === 'cancelled' && stageOf(j) === 'cancelled';  // the whole job was stopped: the row says it once
      const title = r.stage === 'cancelled' ? 'Stopped' : r.stage === 'error' ? FAIL[r.error_code] || 'Failed' : RUN[r.stage] || r.stage;
      const tone = r.stage === 'done' ? 'is-success' : fail ? (r.stage === 'error' ? 'is-danger' : 'is-neutral') : r.stage === 'waiting' ? 'is-neutral' : 'is-info';
      const pct = r.stage === 'transcribing' || r.stage === 'loading' ? Math.round((Number(r.progress) || 0) * 100) + '%' : '';
      const headSig = [r.model, modelName(r.model), modelIcon(r.model), title, tone, runLine(r), pct, r.stage].join('|');
      const head = li.querySelector('.act-run-head');
      if (li.dataset.head !== headSig) {
        li.dataset.head = headSig;
        head.innerHTML = `<span class="act-run-icon">${icon(modelIcon(r.model), 13)}</span><b>${esc(modelName(r.model))}</b>
          <span class="badge ${tone}">${r.stage === 'transcribing' || r.stage === 'loading' ? '<span class="act-live-dot" aria-hidden="true"></span>' : ''}${esc(title)}</span>
          <span class="act-run-line">${esc(runLine(r))}</span><span class="act-run-pct">${pct}</span>`;
      }
      const bar = li.querySelector('.progress-bar');
      const p = r.stage === 'done' ? 1 : Math.max(0, Math.min(1, Number(r.progress) || 0));
      bar.style.width = (fail ? 0 : Math.max(r.stage === 'waiting' ? 0 : 2, p * 100)) + '%';
      bar.classList.toggle('is-active', r.stage === 'transcribing');
      li.querySelector('.act-run-bar').hidden = fail || isFin(j);  // finished: the chips say it all
      const box = li.querySelector('.act-run-fail');
      const retry = canRetry(j, r), quota = r.error_code === 'gemini_quota';
      const busy = row.busy && row.busy.k === k ? row.busy.act : '';
      const failSig = fail && !quiet ? [r.error, r.error_code, r.retry_at, retry, busy, Boolean(row.busy), quota ? resetsIn(r.retry_at) : ''].join('|') : '';
      if (box.dataset.sig !== failSig) {
        const act = box.contains(document.activeElement) ? document.activeElement.dataset.act : null;
        box.dataset.sig = failSig;
        box.hidden = !fail || quiet;
        const spin = '<span class="spinner-sm" aria-hidden="true"></span>', dis = row.busy ? ' disabled' : '';
        const text = r.stage === 'cancelled' ? 'This model was stopped before it finished.' : r.error || 'Something went wrong while transcribing.';
        box.innerHTML = fail ? `<p class="act-run-err"></p>${quota && r.retry_at ? `<span class="act-reset">${esc(resetsIn(r.retry_at))}</span>` : ''}
          ${retry ? `<span class="act-run-acts">
            <button type="button" class="act-link" data-act="retry" data-k="${k}"${dis}>${busy === 'retry' ? spin : icon('refresh', 12)}${quota ? 'Retry anyway' : 'Retry'}<span class="sr-only"> ${esc(modelName(r.model))}</span></button>
            <button type="button" class="act-link" data-act="other" data-k="${k}"${dis} aria-haspopup="menu" aria-expanded="false">${busy === 'other' ? spin : ''}Try another model${icon('chevron', 12)}</button>
          </span>` : ''}` : '';
        if (fail) box.querySelector('.act-run-err').textContent = text;
        if (act) box.querySelector(`[data-act="${act}"]`)?.focus({ preventScroll: true });
      }
    });
  }

  // ───────────────────────────── the log (fetched per expanded job: GET /api/job/{id} with since = what it has, so no
  // segments come back)
  async function loadLog(row) {
    const j = row.job, runs = j.runs || [];
    const q = `since=${j.total_segments ?? 1e9}` + (runs.length ? `&since_runs=${runs.map((r) => r.total_segments ?? 1e9).join(',')}` : '');
    try {
      const r = await fetch(`/api/job/${encodeURIComponent(j.id)}?${q}`, { cache: 'no-store' });
      if (r.status === 404) { row.log = { gone: true }; }
      else if (r.ok) { const full = await r.json(); row.log = { entries: Array.isArray(full.log) ? full.log : null }; }
    } catch { /* keep the last one */ }
    paintLog(row);
  }
  function refreshLogs() {
    for (const row of rows.values()) if (row.expanded && (!row.log || !isFin(row.job) || !row.logFinal)) {
      if (isFin(row.job)) row.logFinal = true;
      loadLog(row);
    }
  }
  const LEVEL = { info: 'info', ok: 'check-circle', warn: 'alert-triangle', error: 'x-circle' };
  const logItem = (e, isNew) => `<li class="lv-${esc(e.level || 'info')}${isNew ? ' is-new' : ''}">
        <time>${num(e.t) ? clock(e.t) : ''}</time><span class="act-log-icon">${icon(LEVEL[e.level] || 'info', 13)}</span>
        <span class="act-log-text">${e.model && !String(e.text || '').startsWith(modelName(e.model)) ? `<b>${esc(modelName(e.model))}</b> ` : ''}${esc(e.text || '')}</span></li>`;
  function paintLog(row) {
    const el = row.el.querySelector('.act-log');
    if (!row.expanded) return;
    const L = row.log, list = el.querySelector('.act-log-list');
    const entries = L?.entries;
    if (entries?.length && list && row.logShown && entries.length >= row.logShown.length
      && row.logShown.every((e, i) => e.t === entries[i].t && e.text === entries[i].text)) {
      // the log only grows: append the new lines (they fade in), follow them unless the reader scrolled up
      if (entries.length === row.logShown.length) return;
      const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
      list.insertAdjacentHTML('beforeend', entries.slice(row.logShown.length).map((e) => logItem(e, true)).join(''));
      row.logShown = entries.slice();
      if (atEnd) list.scrollTop = list.scrollHeight;
      return;
    }
    let html;
    if (!L) html = '<p class="act-log-empty"><span class="spinner-sm" aria-hidden="true"></span> Loading the log…</p>';
    else if (L.gone) html = '<p class="act-log-empty">This job is no longer on the server.</p>';
    else if (!entries) html = '<p class="act-log-empty">This server does not keep a log for its jobs yet.</p>';
    else if (!entries.length) html = '<p class="act-log-empty">Nothing logged yet.</p>';
    else html = `<ol class="act-log-list" aria-label="Log">${entries.map((e) => logItem(e, false)).join('')}</ol>`;
    if (el.dataset.html === html) return;
    el.dataset.html = html;
    el.innerHTML = html;
    row.logShown = entries?.length ? entries.slice() : null;
    const nl = el.querySelector('.act-log-list');
    if (nl) nl.scrollTop = nl.scrollHeight;
  }

  // ───────────────────────────── actions
  async function post(url, fields) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields || {})) fd.append(k, v);
    const r = await fetch(url, { method: 'POST', body: fd });
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) {
      let msg = j?.detail;
      if (Array.isArray(msg)) msg = msg.map((d) => d?.msg).filter(Boolean).join('; ');
      const e = new Error(typeof msg === 'string' && msg ? msg : `The server answered ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return j || {};
  }
  const lower = (m) => m.charAt(0).toLowerCase() + m.slice(1);
  function disarm(row) {
    if (!row.armed) return;
    row.armed = false;
    clearTimeout(row.armTimer);
    paintActions(row);
  }
  async function onRowClick(row, e) {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    const j = row.job, act = b.dataset.act, name = j.name || 'this file';
    if (act === 'log') {
      row.expanded = !row.expanded;
      paintActions(row);
      row.el.querySelector('.act-log').hidden = !row.expanded;
      row.el.classList.toggle('is-open', row.expanded);
      if (row.expanded) { paintLog(row); row.logFinal = false; loadLog(row); }
    } else if (act === 'open') {
      history.pushState(null, '', '#file');
      App.setPanel('file');
      window.dispatchEvent(new CustomEvent('app:open-job', { detail: { id: j.id } }));
    } else if (act === 'stop') {
      if (!row.armed) {  // two steps: a stopped job cannot be resumed, only run again
        row.armed = true;
        paintActions(row);
        row.armTimer = setTimeout(() => disarm(row), 4000);
        return;
      }
      clearTimeout(row.armTimer);
      row.busy = 'stop';
      paintActions(row);
      try {
        await post(`/api/job/${encodeURIComponent(j.id)}/cancel`);
        App.toast(`Stopped ${name}.`, 'info');
        say(`Stopped ${name}`);
      } catch (err) {
        App.toast(`Couldn't stop ${name}: ${err instanceof TypeError ? 'cannot reach the server.' : lower(err.message)}`, 'error');
      } finally { row.busy = null; row.armed = false; paintActions(row); soon(); }
    } else if (act === 'restart') {
      row.busy = 'restart';
      paintActions(row);
      try {
        await post(`/api/job/${encodeURIComponent(j.id)}/restart`);
        App.toast(`${name} runs again.`, 'info');
        say(`${name} runs again`);
      } catch (err) {
        App.toast(`Couldn't run ${name} again: ${err instanceof TypeError ? 'cannot reach the server.' : lower(err.message)}`, err.status === 409 ? 'warning' : 'error');
      } finally { row.busy = null; paintActions(row); soon(); }
    } else if (act === 'retry') {
      retryRun(row, +b.dataset.k);
    } else if (act === 'other') {
      openAltMenu(row, +b.dataset.k, b);
    }
  }
  async function retryRun(row, k, newModel) {
    const j = row.job, r = j.runs?.[k];
    if (!r || row.busy) return;
    row.busy = { k, act: newModel ? 'other' : 'retry' };
    paintRuns(row);
    const fields = { model: r.model };
    if (newModel) fields.new_model = newModel;
    try {
      await post(`/api/job/${encodeURIComponent(j.id)}/retry`, fields);
      const msg = newModel ? `${modelName(newModel)} runs in place of ${modelName(r.model)}.` : `${modelName(r.model)} runs again.`;
      App.toast(msg, 'info');
      say(msg);
    } catch (err) {
      App.toast(`Couldn't run ${modelName(newModel || r.model)} again: ${err instanceof TypeError ? 'cannot reach the server.' : lower(err.message)}`, err.status === 409 ? 'warning' : 'error');
    } finally { row.busy = null; paintRuns(row); soon(); }
  }
  clearBtn.addEventListener('click', async () => {
    if (clearBtn.disabled) return;
    clearBtn.dataset.busy = '1';
    clearBtn.disabled = true;
    try {
      const j = await post('/api/jobs/clear');
      const n = j.removed ?? 0;
      App.toast(n ? `Cleared ${n} finished job${n === 1 ? '' : 's'}.` : 'Nothing to clear.', 'success');
    } catch (err) {
      App.toast(`Couldn't clear the finished jobs: ${err instanceof TypeError ? 'cannot reach the server.' : lower(err.message)}`, 'error');
    } finally { clearBtn.dataset.busy = ''; soon(); }
  });

  // ───────────────────────────── "Try another model": a small menu of the models not in this job yet
  let altMenu = null;
  const GROUP_NAMES = { local: 'Your models', whisper: 'Whisper · OpenAI', gemini: 'Gemini · Google cloud' };
  const groupOf = (m) => (m?.group in GROUP_NAMES ? m.group : App.isCloud(m) ? 'gemini' : 'local');
  function closeAltMenu(refocus) {
    if (!altMenu) return;
    const { panel, row, k } = altMenu;
    altMenu = null;
    panel.classList.add('closing');
    setTimeout(() => panel.remove(), 150);
    paintRuns(row);
    const t = row.el.querySelector(`[data-act="other"][data-k="${k}"]`);
    t?.setAttribute('aria-expanded', 'false');
    if (refocus) t?.focus({ preventScroll: true });
  }
  function openAltMenu(row, k, trigger) {
    if (altMenu) { const same = altMenu.row === row && altMenu.k === k; closeAltMenu(same); if (same) return; }
    const j = row.job, r = j.runs[k], inJob = new Set(j.runs.map((x) => x.model));
    const all = (App.models || []).filter((m) => !inJob.has(m.key));
    const order = groupOf(App.model(r.model) || { key: r.model }) === 'gemini' ? ['gemini', 'local', 'whisper'] : ['local', 'whisper', 'gemini'];
    const groups = order.map((g) => [g, all.filter((m) => groupOf(m) === g)]).filter(([, ms]) => ms.length);
    const panel = document.createElement('div');
    panel.className = 'menu-panel act-alt-menu';
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', `Run another model instead of ${modelName(r.model)}`);
    panel.innerHTML = `<div class="menu-head">Run instead of ${esc(modelName(r.model))}</div>` + (groups.length ? groups.map(([g, ms]) => `
      <div class="menu-group" role="group" aria-label="${esc(GROUP_NAMES[g])}">
        <div class="menu-head">${esc(GROUP_NAMES[g])}</div>
        ${ms.map((m) => {
          const sub = g === 'gemini' ? 'Google cloud · audio is sent to Google' : m.downloaded === false && m.size ? `${m.size} download, first time only` : m.sub || '';
          return `<button type="button" class="menu-item" role="menuitem" data-key="${esc(m.key)}">${icon(modelIcon(m.key), 16)}
            <span class="menu-item-text"><span>${esc(modelName(m.key))}</span>${sub ? `<span class="menu-item-sub${g === 'gemini' || m.downloaded === false ? ' is-warning' : ''}">${esc(sub)}</span>` : ''}</span></button>`;
        }).join('')}
      </div>`).join('') : '<p class="act-alt-empty">Every available model is already in this job.</p>');
    document.body.appendChild(panel);
    const rect = trigger.getBoundingClientRect(), pw = panel.offsetWidth, ph = panel.offsetHeight, below = innerHeight - rect.bottom - 8;
    const flip = ph > below && rect.top > below;
    panel.dataset.placement = flip ? 'top' : 'bottom';
    panel.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - pw - 8))}px`;
    panel.style.top = `${flip ? Math.max(8, rect.top - 6 - Math.min(ph, rect.top - 14)) : rect.bottom + 6}px`;
    panel.style.maxHeight = `${Math.max(160, flip ? rect.top - 14 : below - 6)}px`;
    panel.style.overflowY = 'auto';
    trigger.setAttribute('aria-expanded', 'true');
    altMenu = { panel, row, k, trigger };
    const items = () => $$('.menu-item', panel);
    requestAnimationFrame(() => items()[0]?.focus({ preventScroll: true }));
    panel.addEventListener('click', (e) => {
      const b = e.target.closest('.menu-item');
      if (!b) return;
      closeAltMenu(true);
      retryRun(row, k, b.dataset.key);
    });
    panel.addEventListener('keydown', (e) => {
      const list = items(), i = list.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAltMenu(true); }
      else if (e.key === 'Tab') closeAltMenu(false);
      else if (!list.length) return;
      else if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); list[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); list[list.length - 1].focus(); }
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (altMenu && !altMenu.panel.contains(e.target) && !altMenu.trigger.contains(e.target)) closeAltMenu(false);
  }, true);
  addEventListener('resize', () => closeAltMenu(false));

  // "2 min ago" keeps counting while the panel is open
  setInterval(() => { if (visible()) for (const row of rows.values()) if (!row.leaving) paintRow(row); }, 15000);
  poll();
})();
