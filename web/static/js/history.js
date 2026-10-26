/* History panel: every saved upload and live-microphone session of this account (/api/history), newest first.
   A recording opens in place: its audio, the Gemini summary (made in the background once it is saved, polled here
   while it runs), and the transcript of every model, each line with its time (click to play from there).
   "Ask AI about this" hands the recording to the Ask AI panel through the `app:ask` event. */
(() => {
  'use strict';
  const { $, $$, esc, fmt, icon, toast, copy, download } = window.App;
  const root = $('#panel-history');
  const KM = /[ក-៿]/;
  const km = (t) => (KM.test(t || '') ? ' km' : '');
  const when = (t) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const RUNNING = ['queued', 'running'];
  let items = null, query = '', open = null, outputIdx = 0, timer = null, searchTimer = null, listBusy = false;
  let armed = null;  // the delete button waiting for its second click

  root.innerHTML = `
    <div class="page-header-row">
      <div class="page-header">
        <h1 class="page-title" id="histTitle">History</h1>
        <p class="page-desc">Every file you transcribe and every live session is saved here with its audio. Gemini writes a short summary of each one.</p>
      </div>
      <div class="hist-search">
        <span class="hist-search-icon">${icon('search', 16)}</span>
        <input class="input-field" id="histQuery" type="search" placeholder="Search names, text and summaries" aria-label="Search your recordings" autocomplete="off">
      </div>
    </div>
    <div id="histGemini"></div>
    <div id="histBody" aria-live="polite" aria-busy="true"></div>`;
  const body = $('#histBody', root);

  async function api(url, opts) {
    const r = await fetch(url, { cache: 'no-store', ...opts });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : `The server answered ${r.status}`);
    return j;
  }

  function geminiNote(on) {
    const el = $('#histGemini', root);
    el.innerHTML = on ? '' : `
      <div class="alert-box info hist-note">${icon('sparkles', 16)}
        <span>Summaries and Ask AI use Google Gemini. Recordings are saved either way; connect Gemini to have them summarized.</span>
        <button type="button" class="btn btn-secondary btn-sm" data-act="gemini">Connect Gemini</button>
      </div>`;
  }

  function kindIcon(t) { return t.kind === 'live' ? 'mic' : t.media?.kind === 'video' ? 'video' : 'audio'; }

  function summaryBadge(t) {
    const s = t.summary_status;
    if (s === 'done') return `<span class="badge is-success">${icon('sparkles', 12)}Summary</span>`;
    if (RUNNING.includes(s)) return '<span class="badge is-info checking">Summarizing…</span>';
    if (s === 'error') return '<span class="badge is-warning">No summary</span>';
    return '';
  }

  // ───────────────────────────── list
  async function loadList() {
    if (listBusy) return;
    listBusy = true;
    try {
      const j = await api('/api/history?q=' + encodeURIComponent(query));
      items = j.items;
      geminiNote(j.gemini);
      if (!open) renderList();
    } catch (e) {
      if (!open) body.innerHTML = `<div class="alert-box error">${icon('alert', 16)}<span>${esc(e.message)}</span></div>`;
    } finally {
      listBusy = false;
      body.setAttribute('aria-busy', 'false');
      schedule();
    }
  }

  function renderList() {
    if (!items) { body.innerHTML = '<div class="hist-list">' + '<div class="skeleton-card"><span class="skeleton" style="height:16px;width:40%"></span><span class="skeleton" style="height:12px;width:80%"></span></div>'.repeat(3) + '</div>'; return; }
    if (!items.length) {
      body.innerHTML = query ? `<div class="empty-state"><span class="empty-icon-wrap">${icon('search', 26)}</span><strong>Nothing matches “${esc(query)}”</strong><span>Try other words, in Khmer or English.</span></div>`
        : `<div class="empty-state"><span class="empty-icon-wrap">${icon('archive', 26)}</span><strong>No recordings yet</strong>
          <span>Transcribe a file or use the live microphone: each one is saved here when it is done.</span>
          <span class="hist-empty-acts"><a class="btn btn-secondary btn-sm" href="#file">${icon('upload', 15)}Transcribe a file</a><a class="btn btn-secondary btn-sm" href="#live">${icon('mic', 15)}Live microphone</a></span></div>`;
      return;
    }
    body.innerHTML = `<ul class="hist-list" role="list">${items.map((t) => `
      <li><button type="button" class="flat-card hist-item" data-id="${t.id}">
        <span class="hist-icon">${icon(kindIcon(t), 18)}</span>
        <span class="hist-main">
          <span class="hist-title${km(t.title || t.name)}">${esc(t.title || t.name)}</span>
          <span class="hist-meta">${t.title ? `<span class="hist-name">${esc(t.name)}</span> · ` : ''}${when(t.created)}${t.duration ? ' · ' + fmt(t.duration) : ''}${t.status === 'recording' ? ' · <span class="badge is-danger">Recording</span>' : ''}</span>
          <span class="hist-preview${km(t.preview)}">${esc(t.preview || 'No speech found')}${t.chars > 240 ? '…' : ''}</span>
        </span>
        <span class="hist-side">${summaryBadge(t)}</span>
      </button></li>`).join('')}</ul>`;
  }

  // ───────────────────────────── one recording
  async function openItem(id, focus = true) {
    try {
      const t = await api('/api/history/' + id);
      if (open?.id !== t.id) outputIdx = Math.max(0, t.outputs.findIndex((o) => o.status === 'done' && o.text));
      open = t;
      renderItem(focus);
    } catch (e) {
      toast(e.message, 'error');
      if (open?.id === id) closeItem();
    } finally {
      schedule();
    }
  }

  function closeItem() {
    const id = open?.id;
    open = null;
    stopAudio();
    renderList();
    loadList();
    requestAnimationFrame(() => $(`.hist-item[data-id="${id}"]`, body)?.focus());
  }

  function stopAudio() { const a = $('.hist-audio', body); if (a) a.pause(); }

  function summaryHtml(t) {
    const s = t.summary_status, sum = t.summary;
    if (s === 'done' && sum) {
      const list = (title, xs) => (xs && xs.length ? `<div class="sum-block"><h3>${title}</h3><ul>${xs.map((x) => `<li class="${km(x).trim()}">${esc(x)}</li>`).join('')}</ul></div>` : '');
      return `<p class="sum-text${km(sum.summary)}">${esc(sum.summary)}</p>
        ${list('Key points', sum.key_points)}${list('To do', sum.action_items)}
        ${sum.people && sum.people.length ? `<div class="sum-block"><h3>People mentioned</h3><div class="sum-people">${sum.people.map((p) => `<span class="badge is-neutral${km(p)}">${esc(p)}</span>`).join('')}</div></div>` : ''}
        <p class="sum-foot">Written by ${esc(t.summary_model || 'Gemini')} from the transcript: it can contain mistakes.</p>`;
    }
    if (RUNNING.includes(s)) return `<div class="sum-wait"><span class="spinner-sm" aria-hidden="true"></span>Gemini is reading the transcript and writing a summary…</div>`;
    if (s === 'error') return `<div class="alert-box warning">${icon('alert-triangle', 16)}<span>${esc(t.summary_error || 'The summary could not be made')}</span></div>`;
    if (!t.text) return '<p class="muted">No speech was found, so there is nothing to summarize.</p>';
    return t.gemini ? '<p class="muted">No summary yet.</p>'
      : '<p class="muted">Connect Google Gemini (Model menu → Connect Gemini…) to summarize your recordings.</p>';
  }

  function renderItem(focus) {
    const t = open;
    const sum = t.summary_status === 'done' ? t.summary : null;
    const outs = t.outputs.length ? t.outputs : [{ name: 'Transcript', text: t.text, segments: [], status: 'done' }];
    const out = outs[Math.min(outputIdx, outs.length - 1)];
    const busy = RUNNING.includes(t.summary_status);
    const playing = $('.hist-audio', body);
    const keepAudio = playing && playing.dataset.id === String(t.id);  // a poll must not restart the player
    const audioState = keepAudio ? { time: playing.currentTime, paused: playing.paused } : null;
    body.innerHTML = `
      <div class="hist-detail">
        <div class="hist-top">
          <button type="button" class="btn btn-quiet btn-sm" data-act="back">${icon('back', 15)}All recordings</button>
          <div class="card-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-act="ask" ${t.text ? '' : 'disabled'}>${icon('sparkles', 15)}Ask AI about this</button>
            <button type="button" class="btn btn-quiet btn-sm hist-delete" data-act="delete">${icon('trash', 15)}<span>Delete</span></button>
          </div>
        </div>
        <div class="glass-card hist-card">
          <div class="hist-head">
            <span class="hist-icon is-lg">${icon(kindIcon(t), 22)}</span>
            <div class="hist-head-text">
              <h2 class="hist-detail-title${km(sum?.title || t.name)}" tabindex="-1">${esc(sum?.title || t.name)}</h2>
              <p class="hist-meta">${sum?.title ? esc(t.name) + ' · ' : ''}${when(t.created)}${t.duration ? ' · ' + fmt(t.duration) : ''}${t.language ? ' · ' + (t.language === 'km' ? 'Khmer' : 'English') : ''}${t.status === 'recording' ? ' · <span class="badge is-danger">Still recording</span>' : ''}</p>
            </div>
          </div>
          ${t.audio_url ? `<audio class="hist-audio" data-id="${t.id}" controls preload="metadata" src="${esc(t.audio_url)}"></audio>`
            : t.status === 'recording' ? '<p class="muted hist-noaudio">The audio is saved when the session ends.</p>' : ''}
        </div>
        <div class="glass-card hist-card">
          <div class="card-head">
            <h2 class="card-title">${icon('sparkles', 16)} Summary</h2>
            ${t.text && t.gemini && !busy ? `<button type="button" class="btn btn-quiet btn-sm" data-act="summarize">${icon('refresh', 15)}${t.summary_status === 'done' ? 'Summarize again' : t.summary_status === 'error' ? 'Try again' : 'Summarize'}</button>` : ''}
          </div>
          <div class="sum-body" aria-live="polite">${summaryHtml(t)}</div>
        </div>
        <div class="glass-card hist-card">
          <div class="card-head">
            <h2 class="card-title">Transcript</h2>
            <div class="card-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-act="copy" ${out.text ? '' : 'disabled'}>${icon('copy', 15)}Copy</button>
              <button type="button" class="btn btn-secondary btn-sm" data-act="txt" ${out.text ? '' : 'disabled'}>${icon('download', 15)}.txt</button>
            </div>
          </div>
          ${outs.length > 1 ? `<div class="hist-tabs" role="tablist" aria-label="Model">${outs.map((o, i) => `<button type="button" role="tab" class="chip${i === outputIdx ? ' active' : ''}" aria-selected="${i === outputIdx}" data-out="${i}">${esc(o.name)}${o.status !== 'done' ? ' · failed' : ''}</button>`).join('')}</div>` : ''}
          ${out.status !== 'done' && out.error ? `<div class="alert-box error">${icon('alert', 16)}<span>${esc(out.error)}</span></div>` : ''}
          <div class="hist-segs">${out.segments.length ? out.segments.filter((s) => s.text).map((s) => `
            <div class="hist-seg">
              <button type="button" class="hist-time" data-seek="${s.start}" ${t.audio_url ? '' : 'disabled'} aria-label="Play from ${fmt(s.start)}">${fmt(s.start)}</button>
              <p class="hist-seg-text${km(s.text)}">${esc(s.text)}</p>
            </div>`).join('') : `<p class="hist-seg-text${km(out.text)}">${esc(out.text || 'No speech was found in this recording.')}</p>`}</div>
        </div>
      </div>`;
    const audio = $('.hist-audio', body);
    if (audio && audioState) {
      audio.addEventListener('loadedmetadata', () => { audio.currentTime = audioState.time; if (!audioState.paused) audio.play().catch(() => {}); }, { once: true });
    }
    if (focus) $('.hist-detail-title', body)?.focus({ preventScroll: true });
  }

  async function del(b) {
    if (armed !== b) {  // two steps: there is no undo
      armed = b;
      b.classList.add('btn-danger');
      b.classList.remove('btn-quiet');
      b.querySelector('span').textContent = 'Click again to delete';
      setTimeout(() => { if (armed === b && b.isConnected) { armed = null; b.classList.remove('btn-danger'); b.classList.add('btn-quiet'); b.querySelector('span').textContent = 'Delete'; } }, 4000);
      return;
    }
    armed = null;
    b.disabled = true;
    try {
      await api('/api/history/' + open.id, { method: 'DELETE' });
      toast('Recording deleted.', 'success');
      items = items?.filter((x) => x.id !== open.id) || null;
      closeItem();
    } catch (e) {
      b.disabled = false;
      toast('Could not delete it: ' + e.message, 'error');
    }
  }

  body.addEventListener('click', async (e) => {
    const item = e.target.closest('.hist-item');
    if (item) { openItem(+item.dataset.id); return; }
    const seek = e.target.closest('[data-seek]');
    if (seek) {
      const a = $('.hist-audio', body);
      if (a) { a.currentTime = +seek.dataset.seek; a.play().catch(() => {}); }
      return;
    }
    const tab = e.target.closest('[data-out]');
    if (tab) { outputIdx = +tab.dataset.out; renderItem(false); return; }
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled || !open) return;
    const out = open.outputs[outputIdx] || { text: open.text };
    const act = b.dataset.act;
    if (act === 'back') closeItem();
    else if (act === 'delete') del(b);
    else if (act === 'copy') {
      const ok = await copy(out.text);
      toast(ok ? 'Transcript copied.' : 'Could not copy: select the text instead.', ok ? 'success' : 'error');
    }
    else if (act === 'txt') download(`${(open.name || 'transcript').replace(/\.[^.]+$/, '')}.txt`, out.text + '\n');
    else if (act === 'ask') {
      window.dispatchEvent(new CustomEvent('app:ask', { detail: { id: open.id, title: open.summary?.title || open.name } }));
      history.pushState(null, '', '#assistant');
      window.App.setPanel('assistant');
    } else if (act === 'summarize') {
      b.disabled = true;
      try {
        const j = await api(`/api/history/${open.id}/summarize`, { method: 'POST' });
        open.summary_status = j.summary_status;
        renderItem(false);
        schedule();
      } catch (err) { b.disabled = false; toast(err.message, 'error'); }
    }
  });
  root.addEventListener('click', (e) => { if (e.target.closest('[data-act=gemini]')) window.App.openGemini(e.target.closest('button')); });
  $('#histQuery', root).addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = e.target.value.trim();
      if (open) { open = null; stopAudio(); }
      loadList();
    }, 250);
  });

  // While something is still changing (a summary being written, a live session still recording), look again soon
  function schedule() {
    clearTimeout(timer);
    if (window.App.panel !== 'history' || document.hidden) return;
    const changing = open ? RUNNING.includes(open.summary_status) || open.status === 'recording'
      : (items || []).some((t) => RUNNING.includes(t.summary_status) || t.status === 'recording');
    timer = setTimeout(() => (open ? openItem(open.id, false) : loadList()), changing ? 2500 : 30000);
  }

  function onPanel(name) {
    if (name !== 'history') { clearTimeout(timer); stopAudio(); return; }
    if (open) openItem(open.id, false); else { renderList(); loadList(); }
  }
  window.addEventListener('app:panel', (e) => onPanel(e.detail.panel));
  if (window.App.panel === 'history') onPanel('history');  // the page opened on History before this script ran
  document.addEventListener('visibilitychange', () => { if (!document.hidden && window.App.panel === 'history') schedule(); });
  window.addEventListener('app:info', (e) => geminiNote(!!e.detail?.gemini?.configured));
  window.addEventListener('app:history-open', (e) => openItem(e.detail.id));  // a [#id] link in Ask AI
})();
