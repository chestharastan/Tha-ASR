/* Test clips: random held-out clips next to the correct text; transcribe with one or several models in one job and
   show each model's text with CER / WER (the best score is highlighted). Works with servers that predate `models=`:
   a job without `runs` is the primary model's only run, and the other models then run as jobs of their own. */
(() => {
  'use strict';
  const { $, esc, fmt, icon } = App;
  const grid = $('#clips');
  const newBtn = $('#newClips');
  const NAMES = { 'finetuned-v2': 'Fine-tuned v2', finetuned: 'Fine-tuned v1', original: 'Original' };
  const modelName = (key) => NAMES[key] || App.modelShort(key);
  const modelIcon = (key) => App.modelIcon?.(key) || (App.isCloud(key) ? 'cloud' : 'wave');
  // "Run selected (N)" runs every model ticked in the top bar in one job; the quick buttons stay as they were
  function selectedButton(actions) {
    const { models } = App.cfg(), b = actions.querySelector('[data-m=selected]');
    if (!b) return;
    b.disabled = actions.dataset.busy === '1';
    const cloud = models.some((k) => App.isCloud(k));
    const html = `${icon(cloud ? 'cloud' : 'play', 14)}Run selected <span class="btn-count">${models.length}</span>`;
    if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
    const names = models.map(modelName).join(', ');
    b.setAttribute('aria-label', `Transcribe with the selected model${models.length === 1 ? '' : 's'}: ${names}${cloud ? ' (sends the clip to Google)' : ''}`);
    b.title = models.length === 1 ? `Runs ${names}` : `Runs ${names} on this clip`;
  }
  const syncSelected = () => grid.querySelectorAll('.clip-actions').forEach(selectedButton);
  window.addEventListener('app:cfg', syncSelected);
  window.addEventListener('app:info', syncSelected);
  const FINISHED = new Set(['done', 'error', 'cancelled']);
  let loaded = false, loading = false;

  // ───────────────────────────── job helpers
  function formFor({ sample, models }) {
    const c = App.cfg(), fd = new FormData();
    fd.append('models', models.join(','));
    fd.append('model', models[0]);  // servers without `models=` read this one
    fd.append('language', c.language);
    fd.append('chunk', '15');
    fd.append('sample', sample);
    return fd;
  }
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const STAGE_TEXT = { queued: 'Waiting for another job', probing: 'Reading the clip', converting: 'Converting to 16 kHz',
    detecting: 'Finding speech', transcribing: 'Transcribing' };
  const RUN_TEXT = { waiting: 'Waiting its turn', loading: 'Loading the model', transcribing: 'Transcribing' };
  const pill = (sc) => {
    if (!sc || !isFinite(Number(sc.value))) return '';
    const v = Number(sc.value), k = v < 10 ? 'is-success' : v < 25 ? 'is-warning' : 'is-danger';
    return `<span class="badge ${k}" title="${sc.metric === 'CER' ? 'Character' : 'Word'} error rate against the correct text">${esc(sc.metric)} ${v.toFixed(1)}%</span>`;
  };

  // ───────────────────────────── one result row per model: waiting -> working (own progress) -> text + score
  function makeRow(key, lang) {
    const el = document.createElement('div');
    el.className = 'res is-pending';
    el.dataset.model = key;
    el.innerHTML = `<div class="res-head"><span class="res-icon">${icon(modelIcon(key), 14)}</span><b>${esc(modelName(key))}</b>
        <span class="res-stage">Waiting…</span><span class="res-pct"></span></div>
      <div class="progress" role="progressbar" aria-label="${esc(modelName(key))} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="progress-bar" style="width:2%"></div></div>`;
    return { key, el, lang, segs: [], state: 'pending', stageHtml: '' };
  }
  function setPending(row, { text, progress = null, busy = true, eta = null }) {
    if (row.state !== 'pending') return;
    const stageEl = row.el.querySelector('.res-stage'), bar = row.el.querySelector('.progress-bar'), prog = row.el.querySelector('.progress');
    const html = (busy ? '<span class="spinner-sm" aria-hidden="true"></span>' : '') + `<span class="res-stage-text">${esc(text)}`
      + (busy && eta != null && eta > 0.5 ? ` <span class="res-eta">· ${eta < 60 ? Math.ceil(eta) + ' s' : fmt(eta)} left</span>` : '') + '</span>';
    if (row.stageHtml !== html) { stageEl.innerHTML = html; row.stageHtml = html; }
    row.el.classList.toggle('is-waiting', !busy);
    bar.classList.toggle('is-active', busy);
    const p = progress == null ? null : Math.max(0, Math.min(1, Number(progress) || 0));
    bar.style.width = Math.max(2, (p ?? 0) * 100) + '%';
    prog.setAttribute('aria-valuenow', String(Math.round((p ?? 0) * 100)));
    row.el.querySelector('.res-pct').textContent = busy && p != null && p > 0 ? Math.round(p * 100) + '%' : '';
  }
  function setDone(row, { score, elapsed }) {
    row.state = 'done';
    row.score = score && isFinite(Number(score.value)) ? Number(score.value) : null;
    const text = row.segs.map((sg) => String(sg.text || '').trim()).filter(Boolean).join(' ');
    row.el.className = 'res';
    row.el.innerHTML = `<div class="res-head">${App.successCheck(15)}<b>${esc(modelName(row.key))}</b>${pill(score)}<span class="res-best" hidden>Best</span>
        <span class="res-time">${elapsed != null ? Number(elapsed).toFixed(2) + ' s' : ''}</span></div>
      <div class="res-text ${row.lang === 'km' ? 'km' : ''}">${esc(text) || '<i class="muted">(no speech found)</i>'}</div>`;
  }
  function setFailed(row, message, cancelled = false) {
    if (row.state !== 'pending') return;
    row.state = cancelled ? 'cancelled' : 'error';
    row.el.className = 'res ' + (cancelled ? 'is-cancelled' : 'is-error');
    row.el.innerHTML = `<div class="res-head">${icon(cancelled ? 'x-circle' : 'alert', 14)}<b>${esc(modelName(row.key))}</b></div><div class="res-msg"></div>`;
    row.el.querySelector('.res-msg').textContent = message || (cancelled ? 'Cancelled.' : 'Transcription failed.');
  }
  // Several finished runs with scores: the lowest error rate gets the highlight (none when they all tie)
  function markBest(rows) {
    const scored = rows.filter((r) => r.state === 'done' && r.score != null);
    if (scored.length < 2) return;
    const lo = Math.min(...scored.map((r) => r.score)), hi = Math.max(...scored.map((r) => r.score));
    if (lo === hi) return;
    scored.filter((r) => r.score === lo).forEach((r) => {
      r.el.classList.add('is-best');
      const b = r.el.querySelector('.res-best');
      if (b) { b.hidden = false; b.title = 'Lowest error rate of these runs'; }
    });
  }

  // One job runs every model in `rows` (servers with `runs`); polls with since / since_runs so segments come once
  async function runJob(sample, rows) {
    const models = rows.map((r) => r.key);
    const r = await fetch('/api/transcribe', { method: 'POST', body: formFor({ sample, models }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({ detail: r.statusText }))).detail || r.statusText);
    const { id } = await r.json();
    let since = 0, sinceRuns = rows.map(() => 0);
    for (;;) {
      const pr = await fetch(`/api/job/${id}?since=${since}&since_runs=${sinceRuns.join(',')}`, { cache: 'no-store' });
      if (!pr.ok) throw new Error('The server no longer knows this job (was it restarted?)');
      const j = await pr.json();
      const stage = j.stage || j.status, early = !!STAGE_TEXT[stage] && stage !== 'transcribing';
      const runs = Array.isArray(j.runs) ? j.runs : null;  // [] = a newer server that has not set up its runs yet
      if (runs) {
        runs.forEach((run, i) => {
          const row = rows.find((x) => x.key === run.model) || rows[i];
          if (!row) return;
          const k = rows.indexOf(row);
          row.segs.push(...(run.segments || []));
          sinceRuns[k] = row.segs.length;
          if (row.state !== 'pending') return;
          if (run.stage === 'done') setDone(row, run);
          else if (run.stage === 'error') setFailed(row, run.error);
          else if (run.stage === 'cancelled') setFailed(row, run.error || 'Cancelled.', true);
          else if (early) setPending(row, { text: j.message || STAGE_TEXT[stage], busy: true });
          else setPending(row, { text: run.message || RUN_TEXT[run.stage] || run.stage, progress: run.progress, busy: run.stage !== 'waiting', eta: run.eta });
        });
      } else {
        // An older server: the job is the first model's only run; the others wait for their own job
        const row = rows[0];
        row.segs.push(...(j.segments || []));
        since = j.total_segments ?? row.segs.length;
        if (stage === 'done') setDone(row, j);
        else if (stage === 'error') setFailed(row, j.error);
        else if (stage === 'cancelled') setFailed(row, j.error || 'Cancelled.', true);
        else setPending(row, { text: j.message || STAGE_TEXT[stage] || stage, progress: stage === 'transcribing' ? (Number(j.progress) - 0.3) / 0.7 : null, eta: j.eta });
        rows.slice(1).forEach((x) => setPending(x, { text: `Waiting for ${modelName(row.key)}`, busy: false }));
      }
      if (FINISHED.has(stage)) {
        if (runs) rows.forEach((x) => setFailed(x, stage === 'cancelled' ? 'Cancelled.' : j.error || 'This model did not run.', stage === 'cancelled'));
        return runs ? [] : rows.slice(1);  // the models an older server did not run
      }
      await sleep(400);
    }
  }
  async function runModels(sample, rows) {
    let todo = rows;
    while (todo.length) {
      try {
        const left = await runJob(sample, todo);
        if (left.length === todo.length) break;  // safety: nothing moved
        todo = left;
      } catch (e) {
        todo.forEach((x) => setFailed(x, e instanceof TypeError ? 'Cannot reach the server. Is it still running?' : e.message));
        break;
      }
    }
    markBest(rows);
  }

  // ───────────────────────────── one audio player at a time
  let playing = null;
  function stopPlaying() {
    if (!playing) return;
    playing.audio.pause();
    playing.setIcon(false);
    playing = null;
  }

  function card(r, i) {
    const el = document.createElement('article');
    el.className = 'clip-card';
    el.style.setProperty('--i', String(Math.min(i, 11)));
    const lang = r.lang === 'km' ? 'Khmer' : 'English';
    el.innerHTML = `
      <div class="clip-meta"><span class="badge ${r.lang === 'km' ? 'is-info' : 'is-neutral'}">${lang}</span><span>${esc(r.source)}</span>
        <span class="clip-dur">${r.duration.toFixed(1)} s</span></div>
      <div class="player">
        <button type="button" class="icon-btn is-round play" aria-label="Play the clip">${icon('play', 16)}</button>
        <div class="progress" role="progressbar" aria-label="Playback position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="progress-bar"></div></div>
        <time>0:00 / ${fmt(r.duration)}</time>
      </div>
      <div><div class="clip-ref-label">Correct text</div><p class="clip-ref ${r.lang === 'km' ? 'km' : ''}" lang="${r.lang === 'km' ? 'km' : 'en'}">${esc(r.text)}</p></div>
      <div class="clip-actions">
        <button type="button" class="btn btn-primary btn-sm" data-m="selected">${icon('play', 14)}Run selected</button>
        <button type="button" class="btn btn-secondary btn-sm" data-m="finetuned-v2">${icon('sparkles', 14)}Fine-tuned v2</button>
        <button type="button" class="btn btn-secondary btn-sm" data-m="original">Original</button>
        <button type="button" class="btn btn-secondary btn-sm" data-m="both">${icon('columns', 14)}Compare v1 · v2</button>
      </div>
      <div class="results" aria-live="polite"></div>`;

    // Player
    const playBtn = el.querySelector('.play'), bar = el.querySelector('.progress-bar'), prog = el.querySelector('.progress'), time = el.querySelector('time');
    let audio = null;
    const setIcon = (on) => { playBtn.innerHTML = icon(on ? 'pause' : 'play', 16); playBtn.setAttribute('aria-label', on ? 'Pause the clip' : 'Play the clip'); };
    const ensureAudio = () => {
      if (audio) return audio;
      audio = new Audio(`/api/sample_audio?manifest=${encodeURIComponent(r.manifest)}&index=${r.index}`);
      audio.preload = 'auto';
      audio.ontimeupdate = () => {
        const d = audio.duration || r.duration, p = Math.min(100, (audio.currentTime / d) * 100);
        bar.style.width = p + '%'; prog.setAttribute('aria-valuenow', String(Math.round(p)));
        time.textContent = `${fmt(audio.currentTime)} / ${fmt(d)}`;
      };
      audio.onended = () => { setIcon(false); if (playing?.audio === audio) playing = null; };
      audio.onerror = () => { setIcon(false); if (playing?.audio === audio) playing = null; App.toast('Could not play this clip.', 'error'); };
      return audio;
    };
    playBtn.onclick = () => {
      const a = ensureAudio();
      if (playing?.audio === a) { stopPlaying(); return; }
      stopPlaying();
      playing = { audio: a, setIcon };
      setIcon(true);
      a.play().catch(() => a.onerror());
    };
    prog.onclick = (e) => {  // click on the bar to seek
      const a = ensureAudio(), rect = prog.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const d = a.duration || r.duration;
      try { a.currentTime = f * d; } catch { /* not seekable yet */ }
      bar.style.width = f * 100 + '%';
    };

    // Transcribe
    const box = el.querySelector('.results'), actions = el.querySelector('.clip-actions');
    const setBusy = (on) => { actions.dataset.busy = on ? '1' : ''; actions.querySelectorAll('button').forEach((x) => { x.disabled = on; }); };
    selectedButton(actions);
    actions.onclick = async (e) => {
      const b = e.target.closest('button[data-m]');
      if (!b || b.disabled || actions.dataset.busy === '1') return;
      const models = b.dataset.m === 'both' ? ['finetuned', 'finetuned-v2'] :b.dataset.m === 'selected' ? App.cfg().models : [b.dataset.m];
      setBusy(true);
      // All rows appear at once (one per model, in order); each shows its own progress, then its text and score
      const group = document.createElement('div');
      group.className = 'res-group';
      const rows = models.map((m) => makeRow(m, r.lang));
      rows.forEach((x) => group.appendChild(x.el));
      box.prepend(group);
      rows.forEach((x, i) => setPending(x, i ? { text: 'Waiting…', busy: false } : { text: 'Starting…' }));
      try { await runModels(`${r.manifest}:${r.index}`, rows); }
      finally { setBusy(false); App.refreshInfo(); }  // a model may have just been loaded
    };
    return el;
  }

  function skeletons(n) {
    return Array.from({ length: n }, (_, i) => `
      <div class="skeleton-card" style="--i:${i}" aria-hidden="true">
        <span class="skeleton" style="width:40%"></span>
        <span class="skeleton" style="height:30px;border-radius:999px"></span>
        <span class="skeleton" style="width:92%"></span><span class="skeleton" style="width:70%"></span>
        <span class="skeleton" style="width:60%;height:28px"></span>
      </div>`).join('');
  }

  async function loadClips() {
    if (loading) return;
    loading = true; loaded = true;
    stopPlaying();
    newBtn.disabled = true;
    grid.setAttribute('aria-busy', 'true');
    grid.innerHTML = skeletons(6);
    try {
      const r = await fetch('/api/samples?n=6', { cache: 'no-store' });
      if (!r.ok) throw new Error((await r.json().catch(() => ({ detail: r.statusText }))).detail || r.statusText);
      const rows = await r.json();
      grid.innerHTML = '';
      if (!rows.length) {
        grid.innerHTML = `<div class="empty-state flat-card" style="grid-column:1/-1"><span class="empty-icon-wrap">${icon('flask', 26)}</span><strong>No test clips found</strong><span>The held-out test manifests are empty or missing.</span></div>`;
      }
      rows.forEach((row, i) => grid.appendChild(card(row, i)));
    } catch (e) {
      loaded = false;
      grid.innerHTML = `<div class="empty-state flat-card" style="grid-column:1/-1"><span class="empty-icon-wrap">${icon('alert', 26)}</span>
        <strong>Could not load test clips</strong><span>${esc(e.message)}</span>
        <button type="button" class="btn btn-secondary btn-sm" style="margin-top:8px">${icon('refresh', 14)}Try again</button></div>`;
      grid.querySelector('button').onclick = loadClips;
      App.toast('Could not load test clips: ' + e.message, 'error');
    } finally {
      loading = false;
      newBtn.disabled = false;
      grid.removeAttribute('aria-busy');
    }
  }

  newBtn.onclick = loadClips;
  window.addEventListener('app:panel', (e) => {
    if (e.detail.panel === 'clips') { if (!loaded) loadClips(); }
    else stopPlaying();
  });
})();
