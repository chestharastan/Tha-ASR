/* Tha-ASR site: the listening demo, the mixed-language examples, copy buttons and the bar reveal. No dependencies. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const D = window.THA_DEMO;

  /* ---------- helpers ---------- */
  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const langName = { km: "Khmer", en: "English" };

  // segments are [text, differs] pairs; differing pieces get the .d mark
  function paint(el, segs, lang, settle) {
    el.textContent = "";
    el.lang = lang;
    for (const [text, differs] of segs) {
      if (differs) {
        const m = document.createElement("span");
        m.className = "d";
        m.textContent = text;
        el.append(m);
      } else {
        el.append(text);
      }
    }
    if (settle && !reduceMotion) {
      el.classList.remove("settle");
      void el.offsetWidth; // restart the animation
      el.classList.add("settle");
    }
  }

  /* ---------- listening demo ---------- */
  function demo() {
    if (!D || !D.clips || !D.clips.length) return;
    const plate = $("#plate"), rail = $("#rail"), wave = $("#wave"), play = $("#play");
    const said = $("#said"), refText = $("#refText"), refLabel = $("#refLabel");
    const meta = $("#meta"), time = $("#time"), marks = $("#marks");
    const clips = D.clips.slice().sort((a, b) => (a.lang === b.lang ? a.err - b.err : a.lang === "km" ? -1 : 1));

    const audio = new Audio();
    audio.preload = "auto";
    let cur = null, bars = [], raf = 0, seeking = false;

    // rail
    let lastLang = "";
    for (const c of clips) {
      if (c.lang !== lastLang) {
        const g = document.createElement("p");
        g.className = "rail__group";
        g.textContent = langName[c.lang];
        rail.append(g);
        lastLang = c.lang;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "clip";
      b.dataset.id = c.id;
      b.setAttribute("aria-pressed", "false");
      const unit = c.lang === "km" ? "characters" : "words";
      b.setAttribute("aria-label", `${langName[c.lang]} recording, ${Math.round(c.dur)} seconds, ${c.err.toFixed(1)} percent of ${unit} differ`);
      b.innerHTML = `<span class="clip__chip" lang="${c.lang}" aria-hidden="true">${c.lang === "km" ? "ក" : "A"}</span>` +
        `<span class="clip__name">${langName[c.lang]}<small>${Math.round(c.dur)} seconds</small></span>` +
        `<span class="clip__err" aria-hidden="true">${c.err.toFixed(1)}%</span>`;
      b.addEventListener("click", () => select(c.id, true));
      rail.append(b);
    }
    const note = document.createElement("p");
    note.className = "rail__note";
    note.textContent = "The percentage is how much of the text differs from the reference.";
    rail.append(note);

    function setPlaying(on) {
      play.setAttribute("aria-pressed", String(on));
      play.setAttribute("aria-label", on ? "Pause recording" : "Play recording");
    }

    function buildWave(c) {
      wave.textContent = "";
      bars = c.peaks.map((h, i) => {
        const el = document.createElement("i");
        el.style.setProperty("--h", h);
        el.style.setProperty("--i", i);
        wave.append(el);
        return el;
      });
      wave.setAttribute("aria-valuemax", String(Math.round(c.dur)));
      if (!reduceMotion) {
        wave.classList.remove("rise");
        void wave.offsetWidth;
        wave.classList.add("rise");
      }
    }

    function select(id, autoplay) {
      cur = clips.find((c) => c.id === id);
      audio.pause();
      cancelAnimationFrame(raf);
      setPlaying(false);
      audio.src = `audio/${cur.id}.mp3`;
      for (const b of rail.querySelectorAll(".clip")) b.setAttribute("aria-pressed", String(b.dataset.id === id));
      const unit = cur.lang === "km" ? "characters" : "words";
      meta.textContent = `${langName[cur.lang]} recording, ${cur.dur.toFixed(1)} seconds. ` +
        `${cur.err.toFixed(1)}% of ${unit} differ from the reference.`;
      buildWave(cur);
      paint(said, cur.hyp, cur.lang, true);
      paint(refText, cur.ref, cur.lang, true);
      refLabel.textContent = "Reference, written by a person";
      progress(0);
      if (autoplay) toggle();
    }

    function progress(t) {
      const d = cur.dur;
      const n = Math.round((t / d) * bars.length);
      for (let i = 0; i < bars.length; i++) bars[i].classList.toggle("on", i < n);
      time.textContent = fmt(t);
      wave.setAttribute("aria-valuenow", String(Math.round(t)));
      wave.setAttribute("aria-valuetext", `${fmt(t)} of ${fmt(d)}`);
    }

    function tick() {
      progress(audio.currentTime);
      if (!audio.paused) raf = requestAnimationFrame(tick);
    }

    function toggle() {
      if (audio.paused) {
        audio.play().then(() => { setPlaying(true); tick(); }).catch(() => setPlaying(false));
      } else {
        audio.pause();
      }
    }
    audio.addEventListener("pause", () => setPlaying(false));
    audio.addEventListener("play", () => { setPlaying(true); cancelAnimationFrame(raf); tick(); });
    audio.addEventListener("ended", () => { setPlaying(false); progress(0); audio.currentTime = 0; });
    play.addEventListener("click", toggle);

    // seeking: click or drag on the waveform, arrow keys when focused
    const seekTo = (clientX) => {
      const r = wave.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
      const d = audio.duration && isFinite(audio.duration) ? audio.duration : cur.dur;
      audio.currentTime = ratio * d;
      progress(audio.currentTime);
    };
    wave.addEventListener("pointerdown", (e) => { seeking = true; wave.setPointerCapture(e.pointerId); seekTo(e.clientX); });
    wave.addEventListener("pointermove", (e) => { if (seeking) seekTo(e.clientX); });
    wave.addEventListener("pointerup", () => { seeking = false; });
    wave.addEventListener("pointercancel", () => { seeking = false; });
    wave.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 5 : 1;
      const d = audio.duration && isFinite(audio.duration) ? audio.duration : cur.dur;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") audio.currentTime = Math.min(d, audio.currentTime + step);
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") audio.currentTime = Math.max(0, audio.currentTime - step);
      else if (e.key === "Home") audio.currentTime = 0;
      else if (e.key === "End") audio.currentTime = Math.max(0, d - 0.05);
      else if (e.key === " " || e.key === "Enter") toggle();
      else return;
      e.preventDefault();
      progress(audio.currentTime);
    });

    marks.addEventListener("change", () => plate.classList.toggle("marks-off", !marks.checked));

    select(clips[0].id, false);
  }

  /* ---------- mixed-language examples ---------- */
  function mixed() {
    const list = $("#mixedList");
    if (!list || !D || !D.mixed) return;
    for (const m of D.mixed) {
      const li = document.createElement("li");
      const mk = (cls, who, segs) => {
        const wrap = document.createElement("div");
        wrap.className = "ln";
        const label = document.createElement("span");
        label.className = "who";
        label.textContent = who;
        const t = document.createElement("p");
        t.className = `t ${cls}`;
        paint(t, segs, "km");
        wrap.append(label, t);
        return wrap;
      };
      const err = document.createElement("p");
      err.className = "err";
      err.textContent = m.err === 0 ? "No characters differ." : `${m.err.toFixed(1)}% of characters differ.`;
      li.append(mk("t--ref", "Reference sentence", m.ref), mk("", "Tha-ASR wrote", m.hyp), err);
      list.append(li);
    }
  }

  /* ---------- copy buttons ---------- */
  function copyButtons() {
    for (const btn of document.querySelectorAll(".copy")) {
      btn.addEventListener("click", async () => {
        const src = document.getElementById(btn.dataset.copy);
        if (!src) return;
        const text = src.textContent;
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const r = document.createRange();
          r.selectNodeContents(src);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
          document.execCommand("copy");
          s.removeAllRanges();
        }
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1600);
      });
    }
  }

  /* ---------- bars grow in when the table scrolls into view ---------- */
  function reveal() {
    if (reduceMotion || !("IntersectionObserver" in window)) return;
    const tables = document.querySelectorAll(".score");
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) { e.target.classList.add("reveal"); io.unobserve(e.target); }
      }
    }, { threshold: 0.25 });
    for (const t of tables) { t.classList.add("armed"); io.observe(t); }
  }

  demo();
  mixed();
  copyButtons();
  reveal();
})();
