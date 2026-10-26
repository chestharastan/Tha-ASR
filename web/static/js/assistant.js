/* Ask AI panel: a chat with Gemini about the saved recordings, laid out like a chat app.
   Left: the conversations (/api/assistant/conversations), newest first, grouped by day; New chat, search, rename,
   delete. Right: the conversation, and one composer: "+" picks what the chat is about (all recordings or one),
   Think asks for a slower, more careful answer, the microphone fills the box with the app's own speech recognition
   (/api/assistant/dictate, the model picked in the top bar), and send / stop.
   Answers stream (/api/assistant/ask answers one JSON event per line) and are rendered as a small, safe Markdown;
   [#12] in an answer opens recording 12 in History. History's "Ask AI about this" starts a chat via `app:ask`. */
(() => {
  'use strict';
  const { $, $$, esc, icon, toast, store, copy, dropdown } = window.App;
  const root = $('#panel-assistant');
  const KM = /[ក-៿]/;
  const km = (t) => (KM.test(t || '') ? ' km' : '');
  const DICTATE_MAX = 120;  // s: the server reads at most this much of a spoken question

  let convs = [], recordings = [], current = null, messages = [], gemini = true;
  let scope = 'all';            // what the next new chat is about (an open chat has its own)
  let think = store.get('asr-think') === '1';
  let live = null;              // the answer streaming in: {text, el, controller, model, started, firstAt}
  let filter = '', loadedOnce = false;
  let rec = null;               // dictation: {mr, stream, chunks, t0, timer, cancel}

  root.innerHTML = `
    <div class="chat" id="chat" data-empty="true" data-side="closed">
      <aside class="chat-side" aria-label="Conversations">
        <div class="chat-side-top">
          <button type="button" class="chat-side-btn" id="chatNew">${icon('new-chat', 17)}<span>New chat</span></button>
          <button type="button" class="icon-btn is-sm is-quiet chat-side-close" id="chatSideClose" aria-label="Close the list">${icon('x', 16)}</button>
        </div>
        <div class="chat-search">${icon('search', 15)}<input type="search" id="chatSearch" placeholder="Search chats" aria-label="Search chats" autocomplete="off"></div>
        <nav class="chat-list" id="chatList" aria-label="Your chats"></nav>
      </aside>
      <div class="chat-backdrop" id="chatBackdrop"></div>
      <section class="chat-main" aria-labelledby="askTitle">
        <header class="chat-head">
          <button type="button" class="icon-btn is-sm is-quiet chat-side-open" id="chatSideOpen" aria-label="Show chats">${icon('sidebar', 17)}</button>
          <h1 class="chat-title" id="askTitle">Ask AI</h1>
          <button type="button" class="icon-btn is-sm is-quiet" id="chatMore" aria-label="Chat options" aria-haspopup="menu" hidden>${icon('more', 18)}</button>
        </header>
        <div class="chat-scroll" id="chatScroll">
          <div class="chat-thread" id="chatThread" aria-live="polite"></div>
        </div>
        <button type="button" class="chat-jump" id="chatJump" aria-label="Scroll to the newest message" hidden>${icon('arrow-down', 16)}</button>
        <div class="chat-hero">
          <h2 class="chat-hero-title">Ready when you are.</h2>
          <p class="chat-hero-sub" id="chatHeroSub"></p>
        </div>
        <div id="chatGemini"></div>
        <form class="composer" id="composer" autocomplete="off">
          <div class="composer-scope" id="composerScope" hidden></div>
          <div class="composer-row">
            <button type="button" class="c-btn" id="plusBtn" aria-label="Choose what to ask about" aria-haspopup="menu">${icon('plus', 20)}</button>
            <textarea class="composer-input" id="askInput" rows="1" placeholder="Ask about your recordings" aria-label="Your question" maxlength="8000"></textarea>
            <button type="button" class="c-pill" id="thinkBtn" aria-pressed="false" title="Think longer for a more careful answer">${icon('brain', 17)}<span>Think</span></button>
            <button type="button" class="c-btn" id="micBtn" aria-label="Speak your question">${icon('mic', 19)}</button>
            <button type="submit" class="c-send" id="sendBtn" aria-label="Send" disabled>${icon('arrow-up', 19)}</button>
          </div>
        </form>
        <ul class="chat-suggest" id="chatSuggest"></ul>
        <p class="chat-foot">Gemini answers from your transcripts and can make mistakes. Your question and the transcript text are sent to Google.</p>
      </section>
    </div>`;
  const chat = $('#chat', root), thread = $('#chatThread', root), scroller = $('#chatScroll', root);
  const input = $('#askInput', root), send = $('#sendBtn', root), mic = $('#micBtn', root);

  async function api(url, opts) {
    const r = await fetch(url, { cache: 'no-store', ...opts });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : `The server answered ${r.status}`);
    return j;
  }
  const form = (o) => { const f = new FormData(); Object.entries(o).forEach(([k, v]) => f.append(k, v)); return f; };

  // ───────────────────────────── Markdown (escaped first: only these few tags can ever appear)
  function inline(s) {
    return s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[#(\d+)\]/g, '<button type="button" class="chat-cite" data-open="$1" title="Open recording #$1 in History">#$1</button>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  }
  function md(text) {
    const lines = esc(text).split('\n'), out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {  // fenced code
        const code = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
        i++;
        out.push(`<pre><code>${code.join('\n')}</code></pre>`);
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {  // table
        const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
        const head = cells(line);
        const rows = [];
        for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
        out.push(`<div class="chat-table"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      const h = line.match(/^\s*(#{1,4})\s+(.*)/);
      if (h) { out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`); i++; continue; }
      if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {  // a list (nested by indentation is flattened)
        const ordered = /^\s*\d+[.)]\s+/.test(line), tag = ordered ? 'ol' : 'ul', items = [];
        while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) {
          items.push(`<li>${inline(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ''))}</li>`);
          i++;
        }
        out.push(`<${tag}>${items.join('')}</${tag}>`);
        continue;
      }
      if (/^\s*&gt;\s?/.test(line)) {
        const q = [];
        for (; i < lines.length && /^\s*&gt;\s?/.test(lines[i]); i++) q.push(inline(lines[i].replace(/^\s*&gt;\s?/, '')));
        out.push(`<blockquote>${q.join('<br>')}</blockquote>`);
        continue;
      }
      if (/^\s*(---|\*\*\*)\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (line.trim()) {
        const para = [];
        for (; i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4}\s|[-*•]\s|\d+[.)]\s|&gt;|\|)/.test(lines[i]); i++) para.push(inline(lines[i]));
        if (!para.length) { para.push(inline(line)); i++; }
        out.push(`<p>${para.join('<br>')}</p>`);
        continue;
      }
      i++;
    }
    return out.join('');
  }

  // ───────────────────────────── conversations list
  function groupOf(t) {
    const d = new Date(t * 1000), now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if (diff <= 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff <= 7) return 'Previous 7 days';
    if (diff <= 30) return 'Previous 30 days';
    return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  function renderList() {
    const list = $('#chatList', root);
    const shown = convs.filter((c) => !filter || c.title.toLowerCase().includes(filter));
    if (!shown.length) {
      list.innerHTML = `<p class="chat-list-empty">${filter ? 'No chat matches.' : 'Your chats appear here.'}</p>`;
      return;
    }
    let html = '', last = null;
    shown.forEach((c) => {
      const g = groupOf(c.updated);
      if (g !== last) { html += `<div class="chat-group">${esc(g)}</div>`; last = g; }
      html += `<div class="chat-item${current?.id === c.id ? ' is-active' : ''}" data-id="${c.id}">
        <button type="button" class="chat-item-open${km(c.title)}" ${current?.id === c.id ? 'aria-current="page"' : ''} title="${esc(c.title)}">${c.transcript_id ? icon('audio', 13) : ''}<span>${esc(c.title)}</span></button>
        <button type="button" class="chat-item-more" data-more="${c.id}" aria-label="Options for ${esc(c.title)}">${icon('more', 16)}</button>
      </div>`;
    });
    list.innerHTML = html;
  }
  async function loadConvs() {
    try {
      const j = await api('/api/assistant/conversations');
      convs = j.conversations;
      if (j.gemini !== gemini) { gemini = j.gemini; renderGemini(); }
    } catch (e) { toast(e.message, 'error'); }
    renderList();
  }
  async function loadRecordings() {
    try {
      const j = await api('/api/history');
      recordings = j.items.filter((t) => t.chars > 0);
    } catch { recordings = []; }
    renderScope();
  }

  // ───────────────────────────── one conversation
  async function openConv(id, { focus = true } = {}) {
    if (live) stopAnswer();
    try {
      const j = await api('/api/assistant/conversations/' + id);
      current = j.conversation;
      messages = j.messages;
      store.set('asr-chat', current.id);
    } catch (e) {
      toast(e.message, 'error');
      store.set('asr-chat', null);
      newChat();
      return;
    }
    renderAll(true);
    closeSide();
    if (focus) input.focus({ preventScroll: true });
  }
  function newChat(scopeId = 'all') {
    if (live) stopAnswer();
    current = null;
    messages = [];
    scope = String(scopeId);
    store.set('asr-chat', null);
    renderAll();
    closeSide();
    input.focus({ preventScroll: true });
  }
  const scopeOf = () => (current ? (current.transcript_id ? String(current.transcript_id) : 'all') : scope);
  const recordingName = (id) => {
    const r = recordings.find((x) => String(x.id) === String(id));
    if (r) return r.title || r.name;
    return current && String(current.transcript_id) === String(id) ? (current.transcript_title || current.transcript_name || `Recording #${id}`) : `Recording #${id}`;
  };

  function renderAll(toBottom) {
    const empty = !messages.length && !live;
    chat.dataset.empty = String(empty);
    $('#askTitle', root).textContent = current ? current.title : 'Ask AI';
    $('#askTitle', root).classList.toggle('km', KM.test(current?.title || ''));
    $('#chatMore', root).hidden = !current;
    renderList();
    renderScope();
    renderSuggest();
    renderThread();
    if (toBottom) scroller.scrollTop = scroller.scrollHeight;
    updateSend();
  }

  function renderScope() {
    const s = scopeOf(), el = $('#composerScope', root);
    el.hidden = s === 'all';
    if (s !== 'all') {
      const name = recordingName(s);
      el.innerHTML = `<span class="scope-chip">${icon('audio', 13)}<span class="scope-name${km(name)}">${esc(name)}</span><button type="button" class="scope-x" data-scope-clear aria-label="Ask about all recordings instead">${icon('x', 13)}</button></span>`;
    }
    $('#chatHeroSub', root).textContent = s === 'all'
      ? (recordings.length ? `Ask anything about your ${recordings.length} recording${recordings.length === 1 ? '' : 's'}.` : 'Ask anything. Your recordings appear here once something has been transcribed.')
      : `Ask anything about “${recordingName(s)}”.`;
  }

  function renderSuggest() {
    const one = scopeOf() !== 'all';
    const items = one ? [
      ['sparkles', 'Summarize this recording', true],
      ['list', 'What were the main points and decisions?', true],
      ['clock', 'Were any dates, tasks or promises mentioned?', true],
      ['message', 'Translate it into English', true],
    ] : [
      ['sparkles', 'What did I talk about most recently?', true],
      ['list', 'List every task, promise or date in my recordings', true],
      ['search', 'Find where I talked about ', false],
      ['message', 'តើខ្ញុំបាននិយាយអំពីអ្វីខ្លះ?', true],
    ];
    $('#chatSuggest', root).innerHTML = items.map(([ic, text, go]) =>
      `<li><button type="button" class="chat-suggest-item${km(text)}" data-suggest="${esc(text)}" data-go="${go ? 1 : 0}">${icon(ic, 18)}<span>${esc(text.trim())}${go ? '' : '…'}</span></button></li>`).join('');
  }

  function msgHtml(m, i) {
    if (m.role === 'user') {
      return `<div class="msg is-user" data-i="${i}"><div class="msg-bubble${km(m.text)}">${esc(m.text).replace(/\n/g, '<br>')}</div>
        <div class="msg-acts"><button type="button" class="msg-act" data-copy="${i}" aria-label="Copy question">${icon('copy', 15)}</button></div></div>`;
    }
    const lastAnswer = i === messages.length - 1;
    if (m.error) {
      return `<div class="msg is-ai" data-i="${i}"><div class="alert-box error msg-err">${icon('alert', 16)}<span>${esc(m.text)}</span></div>
        ${lastAnswer && !live ? `<div class="msg-acts is-shown"><button type="button" class="btn btn-secondary btn-sm" data-regen>${icon('refresh', 14)}Try again</button></div>` : ''}</div>`;
    }
    const meta = m.meta || {};
    const thought = meta.think && meta.thought ? `<div class="msg-thought">${icon('brain', 14)}Thought for ${Math.max(1, Math.round(meta.thought))} s</div>` : '';
    return `<div class="msg is-ai" data-i="${i}">${thought}
      <div class="msg-body${km(m.text)}">${m.text ? md(m.text) : ''}${meta.stopped ? `<p class="msg-stopped">${m.text ? '' : 'Stopped before Gemini wrote anything. '}<span class="badge is-neutral">Stopped</span></p>` : ''}</div>
      <div class="msg-acts${lastAnswer ? ' is-shown' : ''}">
        ${m.text ? `<button type="button" class="msg-act" data-copy="${i}" aria-label="Copy answer" title="Copy">${icon('copy', 15)}</button>` : ''}
        ${lastAnswer && !live ? `<button type="button" class="msg-act" data-regen aria-label="Answer again" title="Answer again">${icon('refresh', 15)}</button>` : ''}
        ${m.model ? `<span class="msg-model">${esc(m.model)}</span>` : ''}
      </div></div>`;
  }

  function renderThread() {
    thread.innerHTML = messages.map(msgHtml).join('') + (live ? `<div class="msg is-ai is-live"><div class="msg-thought" id="liveThought"></div><div class="msg-body" id="liveBody"></div></div>` : '');
    if (live) { live.el = $('#liveBody', thread); paintLive(); }
  }

  function nearBottom() { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80; }
  function paintLive() {
    if (!live?.el) return;
    const stick = nearBottom();
    const th = $('#liveThought', thread);
    if (!live.text) {
      th.innerHTML = '';
      live.el.innerHTML = `<span class="msg-wait">${think ? 'Thinking longer for a better answer' : 'Thinking'}</span>`;
    } else {
      th.innerHTML = live.think && live.firstAt ? `${icon('brain', 14)}Thought for ${Math.max(1, Math.round((live.firstAt - live.started) / 1000))} s` : '';
      live.el.className = 'msg-body' + km(live.text);
      live.el.innerHTML = md(live.text) + '<span class="msg-caret" aria-hidden="true"></span>';
    }
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }
  let painting = false;
  function schedulePaint() { if (!painting) { painting = true; requestAnimationFrame(() => { painting = false; paintLive(); }); } }

  // ───────────────────────────── asking
  async function ask(question, { regenerate = false } = {}) {
    question = (question || '').trim();
    if (live || !gemini || (!question && !regenerate)) return;
    if (rec) { toast('Finish speaking first (press the microphone again).', 'info'); return; }
    if (regenerate) { while (messages.length && messages[messages.length - 1].role !== 'user') messages.pop(); }
    else { messages.push({ role: 'user', text: question, pending: true }); input.value = ''; grow(); }
    live = { text: '', controller: new AbortController(), started: Date.now(), firstAt: null, think, model: null };
    renderAll(true);
    let finished = false;
    try {
      const r = await fetch('/api/assistant/ask', {
        method: 'POST', signal: live.controller.signal,
        body: form({ question, conversation: current?.id || '', scope: scopeOf(), think: think ? 'true' : 'false', regenerate: regenerate ? 'true' : 'false' }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(typeof j.detail === 'string' ? j.detail : `The server answered ${r.status}`);
      }
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (line.trim()) finished = onEvent(JSON.parse(line)) || finished;
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        if (!regenerate && messages[messages.length - 1]?.pending) { messages.pop(); input.value = question; grow(); }
        toast(e instanceof TypeError ? 'Cannot reach the server.' : e.message, 'error');
      }
    } finally {
      const stopped = live && !finished ? live : null;
      live = null;
      if (stopped && current) {
        // Show what was written at once; the server saves its own copy once Gemini sends its next piece, and that
        // copy (with its id) replaces this one a moment later
        messages.push({ role: 'assistant', text: stopped.text, model: stopped.model, meta: { stopped: true, think: stopped.think }, local: true });
        const id = current.id;
        setTimeout(async () => {
          if (live || current?.id !== id) return;
          try { messages = (await api('/api/assistant/conversations/' + id)).messages; renderAll(); } catch { /* keep ours */ }
        }, 4000);
      }
      renderAll();
      loadConvs();
      if (document.activeElement === document.body || !document.activeElement) input.focus({ preventScroll: true });
    }
  }
  function onEvent(ev) {  // -> true once the answer is complete
    if (ev.type === 'conversation') {
      if (!current) { current = ev.conversation; store.set('asr-chat', current.id); convs = [current, ...convs.filter((c) => c.id !== current.id)]; renderList(); $('#askTitle', root).textContent = current.title; $('#chatMore', root).hidden = false; }
    } else if (ev.type === 'user') {
      const i = messages.findIndex((m) => m.pending);
      if (i >= 0) messages[i] = ev.message;
    } else if (ev.type === 'model') {
      if (live) live.model = ev.model;
    } else if (ev.type === 'delta') {
      if (!live) return false;
      if (!live.firstAt) live.firstAt = Date.now();
      live.text += ev.text;
      schedulePaint();
    } else if (ev.type === 'done' || ev.type === 'error') {
      messages.push(ev.message);
      live = null;
      renderAll();
      return true;
    }
    return false;
  }
  function stopAnswer() { live?.controller.abort(); }

  // ───────────────────────────── composer
  function grow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 220) + 'px'; updateSend(); }
  function updateSend() {
    const streaming = !!live;
    send.classList.toggle('is-stop', streaming);
    send.innerHTML = streaming ? icon('stop', 15) : icon('arrow-up', 19);
    send.setAttribute('aria-label', streaming ? 'Stop answering' : 'Send');
    send.disabled = !streaming && (!input.value.trim() || !gemini || !!rec);
    input.disabled = !gemini;
    mic.disabled = !!rec?.busy;
    $('#thinkBtn', root).setAttribute('aria-pressed', String(think));
  }
  function renderGemini() {
    $('#chatGemini', root).innerHTML = gemini ? '' : `
      <div class="alert-box info chat-note">${icon('key', 16)}<span>Ask AI uses Google Gemini. Connect it with your API key first.</span>
        <button type="button" class="btn btn-secondary btn-sm" data-act="gemini">Connect Gemini</button></div>`;
    updateSend();
  }

  // "+": what the chat is about
  const scopeMenu = document.createElement('div');
  scopeMenu.className = 'menu-panel chat-scope-menu';
  scopeMenu.setAttribute('role', 'menu');
  scopeMenu.setAttribute('aria-label', 'Ask about');
  dropdown($('#plusBtn', root), scopeMenu, {
    align: 'start', itemSel: '[role=menuitemradio],[role=menuitem]', maxHeight: () => Math.round(innerHeight * 0.6),
    onOpen: () => {
      const s = scopeOf();
      const item = (val, label, sub, ic) => `<button type="button" class="menu-item" role="menuitemradio" aria-checked="${s === val}" data-scope="${val}">${icon(ic, 16)}<span class="menu-item-text"><span class="${km(label).trim()}">${esc(label)}</span>${sub ? `<span class="menu-item-sub">${esc(sub)}</span>` : ''}</span><span class="menu-check">${icon('check', 15)}</span></button>`;
      scopeMenu.innerHTML = '<div class="menu-head">Ask about</div>' + item('all', 'All recordings', recordings.length ? `${recordings.length} saved` : 'none saved yet', 'archive') +
        (recordings.length ? '<div class="menu-head">One recording</div>' + recordings.map((r) => item(String(r.id), r.title || r.name, new Date(r.created * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), r.kind === 'live' ? 'mic' : 'audio')).join('') : '') +
        `<div class="menu-foot"><a class="menu-foot-btn" role="menuitem" href="#file">${icon('upload', 15)}Transcribe a new file</a></div>`;
    },
  });
  async function setScope(val) {
    if (current) {
      try { current = await api('/api/assistant/conversations/' + current.id, { method: 'POST', body: form({ scope: val }) }); }
      catch (e) { toast(e.message, 'error'); return; }
      convs = convs.map((c) => (c.id === current.id ? current : c));
    } else scope = val;
    renderAll();
    input.focus({ preventScroll: true });
  }
  scopeMenu.addEventListener('click', (e) => { const b = e.target.closest('[data-scope]'); if (b) setScope(b.dataset.scope); });

  // "…" on a chat (in the list, or next to the open chat's title): rename, delete
  const moreMenu = document.createElement('div');
  moreMenu.className = 'menu-panel chat-more-menu';
  moreMenu.setAttribute('role', 'menu');
  moreMenu.hidden = true;
  moreMenu.innerHTML = `<button type="button" class="menu-item" role="menuitem" data-op="rename">${icon('pencil', 15)}<span class="menu-item-text">Rename</span></button>
    <button type="button" class="menu-item chat-danger" role="menuitem" data-op="delete">${icon('trash', 15)}<span class="menu-item-text">Delete</span></button>`;
  document.body.appendChild(moreMenu);
  let moreFor = null, moreAnchor = null;
  function closeMore(refocus) {
    if (moreMenu.hidden) return;
    moreMenu.hidden = true;
    moreAnchor?.setAttribute('aria-expanded', 'false');
    if (refocus) moreAnchor?.focus({ preventScroll: true });
  }
  function openMore(anchor, id) {
    if (!moreMenu.hidden && moreAnchor === anchor) { closeMore(true); return; }
    closeMore(false);
    moreFor = id;
    moreAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    moreMenu.hidden = false;
    const r = anchor.getBoundingClientRect(), w = moreMenu.offsetWidth, h = moreMenu.offsetHeight;
    moreMenu.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px';
    moreMenu.style.top = (r.bottom + h + 8 > innerHeight ? r.top - h - 4 : r.bottom + 4) + 'px';
    $('.menu-item', moreMenu).focus();
  }
  document.addEventListener('pointerdown', (e) => { if (!moreMenu.hidden && !moreMenu.contains(e.target) && !moreAnchor?.contains(e.target)) closeMore(false); }, true);
  moreMenu.addEventListener('keydown', (e) => {
    const items = $$('.menu-item', moreMenu), i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMore(true); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
    else if (e.key === 'Tab') closeMore(false);
  });
  moreMenu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-op]');
    if (!b) return;
    closeMore(false);
    if (b.dataset.op === 'rename') rename(moreFor); else confirmDelete(moreFor);
  });

  function rename(id) {
    const row = $(`.chat-item[data-id="${id}"]`, root), c = convs.find((x) => x.id === id);
    if (!row || !c) return;
    row.innerHTML = `<input class="chat-rename${km(c.title)}" value="${esc(c.title)}" aria-label="Chat name" maxlength="120">`;
    const box = $('input', row);
    box.focus();
    box.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const title = box.value.trim();
      if (save && title && title !== c.title) {
        try {
          const u = await api('/api/assistant/conversations/' + id, { method: 'POST', body: form({ title }) });
          convs = convs.map((x) => (x.id === id ? u : x));
          if (current?.id === id) current = u;
        } catch (e) { toast(e.message, 'error'); }
      }
      renderAll();
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
    box.addEventListener('blur', () => finish(true));
  }

  function confirmDelete(id) {
    const c = convs.find((x) => x.id === id);
    if (!c) return;
    const opener = document.activeElement;
    const el = document.createElement('div');
    el.className = 'modal-backdrop open';
    el.innerHTML = `<div class="modal-dialog" role="alertdialog" aria-modal="true" aria-labelledby="delTitle" aria-describedby="delText">
        <div class="modal-header"><h2 class="modal-title" id="delTitle">Delete this chat?</h2></div>
        <div class="modal-body"><p id="delText" class="chat-del-text">“<span class="${km(c.title).trim()}">${esc(c.title)}</span>” and its answers will be deleted. Your recordings stay.</p></div>
        <div class="modal-footer"><button type="button" class="btn btn-secondary" data-no>Cancel</button><button type="button" class="btn btn-danger" data-yes>${icon('trash', 15)}Delete</button></div>
      </div>`;
    document.body.appendChild(el);
    const close = () => { el.remove(); opener?.focus?.({ preventScroll: true }); };
    $('[data-no]', el).onclick = close;
    el.addEventListener('click', (e) => { if (e.target === el) close(); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    $('[data-yes]', el).onclick = async () => {
      try {
        await api('/api/assistant/conversations/' + id, { method: 'DELETE' });
        convs = convs.filter((x) => x.id !== id);
        el.remove();
        if (current?.id === id) newChat(); else renderList();
        toast('Chat deleted.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    };
    $('[data-yes]', el).focus();
  }

  // ───────────────────────────── speaking the question (the app's own speech recognition)
  const fmtS = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  async function startDictation() {
    if (!navigator.mediaDevices?.getUserMedia || typeof window.MediaRecorder === 'undefined') { toast(window.App.micError(), 'error'); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { toast(window.App.micError(e), 'error'); return; }
    const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    const mime = types.find((t) => MediaRecorder.isTypeSupported?.(t));
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    rec = { mr, stream, chunks: [], t0: Date.now(), cancel: false, busy: false, placeholder: input.placeholder };
    mr.ondataavailable = (e) => { if (e.data?.size) rec.chunks.push(e.data); };
    mr.onstop = () => finishDictation();
    mr.start(250);
    mic.classList.add('is-rec');
    mic.setAttribute('aria-label', 'Stop and turn speech into text');
    const tick = () => {
      if (!rec || rec.busy) return;
      const s = (Date.now() - rec.t0) / 1000;
      input.placeholder = `Listening… ${fmtS(s)} · press the microphone when you are done`;
      if (s >= DICTATE_MAX) rec.mr.stop();
    };
    tick();
    rec.timer = setInterval(tick, 250);
    updateSend();
  }
  async function finishDictation() {
    const r = rec;
    clearInterval(r.timer);
    r.stream.getTracks().forEach((t) => t.stop());
    mic.classList.remove('is-rec');
    mic.setAttribute('aria-label', 'Speak your question');
    if (r.cancel || !r.chunks.length) { input.placeholder = r.placeholder; rec = null; updateSend(); return; }
    r.busy = true;
    const cfg = window.App.cfg();
    input.placeholder = `Turning your speech into text with ${window.App.modelShort(cfg.model)}…`;
    mic.classList.add('is-busy');
    mic.innerHTML = '<span class="spinner-sm" aria-hidden="true"></span>';
    updateSend();
    try {
      const type = (r.mr.mimeType || 'audio/webm').split(';')[0];
      const j = await api('/api/assistant/dictate', { method: 'POST', body: form({ file: new File(r.chunks, 'question.' + (type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm'), { type }), model: cfg.model, language: cfg.language }) });
      if (j.text) {
        input.value = (input.value.trim() ? input.value.trim() + ' ' : '') + j.text;
        input.classList.toggle('km', KM.test(input.value));
      } else toast('No speech was heard. Try again a little closer to the microphone.', 'warning');
    } catch (e) {
      toast('Could not turn your speech into text: ' + e.message, 'error');
    } finally {
      rec = null;
      input.placeholder = r.placeholder;
      mic.classList.remove('is-busy');
      mic.innerHTML = icon('mic', 19);
      grow();
      input.focus();
    }
  }

  // ───────────────────────────── side list (a drawer on narrow screens)
  const openSide = () => { chat.dataset.side = 'open'; $('#chatSearch', root).focus({ preventScroll: true }); };
  const closeSide = () => { chat.dataset.side = 'closed'; };

  // ───────────────────────────── events
  $('#composer', root).addEventListener('submit', (e) => { e.preventDefault(); if (live) stopAnswer(); else ask(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!live) ask(input.value); }
  });
  input.addEventListener('input', () => { input.classList.toggle('km', KM.test(input.value)); grow(); });
  $('#thinkBtn', root).addEventListener('click', () => { think = !think; store.set('asr-think', think ? '1' : '0'); updateSend(); });
  mic.addEventListener('click', () => { if (rec && !rec.busy) rec.mr.stop(); else if (!rec) startDictation(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || window.App.panel !== 'assistant') return;
    if (rec && !rec.busy) { rec.cancel = true; rec.mr.stop(); }
    else if (live) stopAnswer();
    else if (chat.dataset.side === 'open') closeSide();
  });
  $('#chatNew', root).addEventListener('click', () => newChat());
  $('#chatSideOpen', root).addEventListener('click', openSide);
  $('#chatSideClose', root).addEventListener('click', closeSide);
  $('#chatBackdrop', root).addEventListener('click', closeSide);
  $('#chatSearch', root).addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); renderList(); });
  $('#chatList', root).addEventListener('click', (e) => {
    const more = e.target.closest('[data-more]');
    if (more) { openMore(more, +more.dataset.more); return; }
    const open = e.target.closest('.chat-item-open');
    if (open) openConv(+open.closest('.chat-item').dataset.id);
  });
  $('#chatMore', root).addEventListener('click', (e) => { if (current) openMore(e.currentTarget, current.id); });
  root.addEventListener('click', async (e) => {
    const sug = e.target.closest('[data-suggest]');
    if (sug) {
      if (sug.dataset.go === '1') ask(sug.dataset.suggest);
      else { input.value = sug.dataset.suggest; grow(); input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      return;
    }
    if (e.target.closest('[data-scope-clear]')) { setScope('all'); return; }
    if (e.target.closest('[data-regen]')) { ask('', { regenerate: true }); return; }
    const cp = e.target.closest('[data-copy]');
    if (cp) {
      const ok = await copy(messages[+cp.dataset.copy]?.text || '');
      cp.innerHTML = icon(ok ? 'check' : 'x', 15);
      setTimeout(() => { cp.innerHTML = icon('copy', 15); }, 1500);
      return;
    }
    const cite = e.target.closest('[data-open]');
    if (cite) {
      window.dispatchEvent(new CustomEvent('app:history-open', { detail: { id: +cite.dataset.open } }));
      history.pushState(null, '', '#history');
      window.App.setPanel('history');
      return;
    }
    if (e.target.closest('[data-act=gemini]')) window.App.openGemini(e.target.closest('button'));
  });
  scroller.addEventListener('scroll', () => { $('#chatJump', root).hidden = nearBottom(); }, { passive: true });
  $('#chatJump', root).addEventListener('click', () => scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }));

  window.addEventListener('app:ask', (e) => {  // History: "Ask AI about this" -> a new chat about that recording
    loadedOnce = true;
    newChat(e.detail.id);
    loadRecordings();
    loadConvs();
  });
  async function onPanel(name) {
    if (name !== 'assistant') return;
    renderGemini();
    if (!loadedOnce) {
      loadedOnce = true;
      renderAll();
      await Promise.all([loadConvs(), loadRecordings()]);
      const last = +store.get('asr-chat');
      if (last && convs.some((c) => c.id === last)) await openConv(last, { focus: false });
      else renderAll();
    } else {
      loadConvs();
      loadRecordings();
    }
    if (gemini) input.focus({ preventScroll: true });
  }
  window.addEventListener('app:panel', (e) => onPanel(e.detail.panel));
  window.addEventListener('app:info', (e) => {
    const on = !!e.detail?.gemini?.configured;
    if (on !== gemini) { gemini = on; renderGemini(); }
  });
  renderAll();
  if (window.App.panel === 'assistant') onPanel('assistant');  // the page opened on Ask AI before this script ran
})();
