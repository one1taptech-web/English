/* Browser speech: listening (Web Speech API + a simple voice-activity meter)
   and speaking (speechSynthesis). Free, no keys needed. Best in Chrome or Edge. */
(function (root) {
  'use strict';

  const SR = root.SpeechRecognition || root.webkitSpeechRecognition;

  /* ---------- Ear: continuous speech recognition ---------- */
  class Ear {
    constructor({ lang, onFinal, onInterim, onError }) {
      this.lang = lang; this.onFinal = onFinal; this.onInterim = onInterim; this.onError = onError;
      this.want = false; this.rec = null; this.restartTimer = null;
    }
    static supported() { return !!SR; }
    _make() {
      const r = new SR();
      r.lang = this.lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
      r.onresult = e => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) this.onFinal(res[0].transcript);
          else interim += res[0].transcript;
        }
        this.onInterim(interim);
      };
      r.onerror = e => {
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.want = false; }
        this.onError && this.onError(e.error);
      };
      r.onend = () => {
        this.rec = null;
        // Chrome ends recognition on its own after a while; keep it alive.
        if (this.want) this.restartTimer = setTimeout(() => this._start(), 120);
      };
      return r;
    }
    _start() {
      if (!this.want || this.rec) return;
      try { this.rec = this._make(); this.rec.start(); } catch (e) { this.rec = null; }
    }
    start() { this.want = true; this._start(); }
    stop() {
      this.want = false; clearTimeout(this.restartTimer);
      if (this.rec) { try { this.rec.abort(); } catch (e) {} this.rec = null; }
    }
    get running() { return this.want; }
  }

  /* ---------- Meter: microphone loudness, for "are they still making sound?" ---------- */
  class Meter {
    constructor() { this.level = 0; this.floor = 0.01; this.lastVoiceAt = 0; this.ok = false; this.ctx = null; }
    async start() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        this.stream = stream;
        this.ctx = new (root.AudioContext || root.webkitAudioContext)();
        const src = this.ctx.createMediaStreamSource(stream);
        const an = this.ctx.createAnalyser(); an.fftSize = 1024; src.connect(an);
        const buf = new Float32Array(an.fftSize);
        this.ok = true;
        const tick = () => {
          if (!this.ok) return;
          an.getFloatTimeDomainData(buf);
          let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
          const rms = Math.sqrt(s / buf.length);
          // Slowly track background noise; "voice" is clearly above it.
          this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.999 + rms * 0.001;
          this.level = Math.min(1, rms / Math.max(this.floor * 6, 0.02));
          if (rms > Math.max(this.floor * 3, 0.012)) this.lastVoiceAt = performance.now();
          this.raf = requestAnimationFrame(tick);
        };
        tick();
        return true;
      } catch (e) { this.ok = false; return false; }
    }
    stop() {
      this.ok = false; cancelAnimationFrame(this.raf);
      if (this.stream) this.stream.getTracks().forEach(t => t.stop());
      if (this.ctx) this.ctx.close().catch(() => {});
      this.stream = null; this.ctx = null; this.level = 0;
    }
  }

  /* ---------- Mouth: text to speech with a queue ---------- */
  class Mouth {
    constructor() { this.pending = 0; this.voice = null; this.rate = 1; this.onIdle = null; this.onStart = null; this.gen = 0; }
    static voices() {
      return (root.speechSynthesis ? speechSynthesis.getVoices() : []).filter(v => /^en(-|_|$)/i.test(v.lang));
    }
    static bestVoice(name) {
      const vs = Mouth.voices();
      if (name) { const v = vs.find(x => x.name === name); if (v) return v; }
      const prefs = [/natural/i, /google us english/i, /google uk english female/i, /samantha/i, /aria|jenny|guy/i, /google/i];
      for (const p of prefs) { const v = vs.find(x => p.test(x.name)); if (v) return v; }
      return vs[0] || null;
    }
    get speaking() { return this.pending > 0; }
    say(text, { rate } = {}) {
      if (!text || !root.speechSynthesis) return;
      const gen = this.gen;
      const u = new SpeechSynthesisUtterance(text.replace(/[*_#`]/g, ''));
      if (this.voice) { u.voice = this.voice; u.lang = this.voice.lang; }
      u.rate = rate || this.rate;
      this.pending++;
      let finished = false;
      const done = () => {
        if (finished) return; finished = true; clearTimeout(watchdog);
        if (gen !== this.gen) return;
        this.pending = Math.max(0, this.pending - 1);
        if (this.pending === 0 && this.onIdle) this.onIdle();
      };
      // Some browsers never fire onend; don't get stuck.
      const watchdog = setTimeout(done, 2500 + text.length * 95 / u.rate);
      u.onstart = () => { if (gen === this.gen && this.onStart) this.onStart(); };
      u.onend = done; u.onerror = done;
      speechSynthesis.speak(u);
    }
    stop() {
      this.gen++; this.pending = 0;
      if (root.speechSynthesis) speechSynthesis.cancel();
    }
  }

  root.Speech = { Ear, Meter, Mouth };
})(window);
