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


  /* ---------- Mic: records your voice and cuts it into clips at your pauses ----------
     Used where the browser's own speech recognition is missing or unreliable (iPhone/iPad).
     Each clip is turned into a small WAV file and written down by the AI service. */
  function wavBase64(chunks, inRate) {
    const outRate = 16000, ratio = inRate / outRate;
    let len = 0; chunks.forEach(c => { len += c.length; });
    const all = new Float32Array(len); let o = 0;
    chunks.forEach(c => { all.set(c, o); o += c.length; });
    const n = Math.floor(len / ratio);
    const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, outRate, true); v.setUint32(28, outRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    let peak = 0; for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(all[i]));
    const gain = peak > 0 && peak < 0.5 ? Math.min(4, 0.7 / peak) : 1; // lift quiet phone mics
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio), b = Math.min(len, Math.floor((i + 1) * ratio));
      let sum = 0; for (let j = a; j < b; j++) sum += all[j];
      const x = Math.max(-1, Math.min(1, (sum / Math.max(1, b - a)) * gain));
      v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    }
    const bytes = new Uint8Array(buf); let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  class Mic {
    constructor({ onSegment, onVoice, onError, pauseMs }) {
      this.onSegment = onSegment; this.onVoice = onVoice; this.onError = onError;
      this.pauseMs = pauseMs || 850;
      this.ok = false; this.level = 0; this.lastVoiceAt = 0; this.floor = 0.008;
      this.seg = []; this.segVoice = false; this.segStart = 0; this.run = 0; this.live = false;
    }
    static supported() { return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (root.AudioContext || root.webkitAudioContext)); }
    // Call from a tap/click so the phone allows audio.
    prime() {
      if (!this.ctx) this.ctx = new (root.AudioContext || root.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    }
    async start() { this.prime(); this.live = true; return this.resume(); }
    async resume() {
      this.live = true;
      if (this.stream) return true;
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (e) {
        this.ok = false;
        this.onError && this.onError(e && e.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture');
        return false;
      }
      if (!this.live) { this._closeStream(); return false; }
      if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
      this.proc.onaudioprocess = e => this._audio(e.inputBuffer.getChannelData(0));
      this.src.connect(this.proc); this.proc.connect(this.ctx.destination);
      this.ok = true; this.seg = []; this.segVoice = false; this.run = 0;
      return true;
    }
    _audio(data) {
      const t = performance.now();
      let s = 0; for (let i = 0; i < data.length; i++) s += data[i] * data[i];
      const rms = Math.sqrt(s / data.length);
      this.floor = rms < this.floor ? this.floor * 0.8 + rms * 0.2 : this.floor * 0.998 + rms * 0.002;
      this.level = Math.min(1, rms / Math.max(this.floor * 6, 0.02));
      const voiced = rms > Math.max(this.floor * 2.8, 0.01);
      const chunkMs = data.length / this.ctx.sampleRate * 1000;
      this.seg.push(new Float32Array(data));
      if (voiced) {
        this.lastVoiceAt = t; this.run += chunkMs;
        if (!this.segVoice && this.run >= 160) { this.segVoice = true; this.segStart = t; this.onVoice && this.onVoice(); }
      } else {
        this.run = 0;
        if (!this.segVoice && this.seg.length > 4) this.seg.splice(0, this.seg.length - 4); // keep a short lead-in
      }
      if (this.segVoice && (t - this.lastVoiceAt > this.pauseMs || t - this.segStart > 20000)) this.flush();
    }
    // Send whatever has been said so far as a clip.
    flush() {
      if (!this.segVoice || !this.seg.length) { this.seg = []; this.segVoice = false; return; }
      const chunks = this.seg, rate = this.ctx.sampleRate;
      const ms = chunks.reduce((a, c) => a + c.length, 0) / rate * 1000;
      this.seg = []; this.segVoice = false; this.run = 0;
      if (ms < 300) return;
      try { this.onSegment(wavBase64(chunks, rate), ms); } catch (e) { this.onError && this.onError('encode'); }
    }
    _closeStream() {
      if (this.proc) { this.proc.onaudioprocess = null; try { this.proc.disconnect(); this.src.disconnect(); } catch (e) {} }
      if (this.stream) this.stream.getTracks().forEach(tr => tr.stop());
      this.stream = null; this.proc = null; this.src = null; this.ok = false; this.level = 0;
    }
    // Let go of the mic (e.g. while the partner talks, so phones play at full volume).
    pause(keep) { if (keep) this.flush(); else { this.seg = []; this.segVoice = false; } this.live = false; this._closeStream(); }
    get running() { return this.live; }
    stop() { this.pause(false); if (this.ctx) { this.ctx.close().catch(() => {}); this.ctx = null; } }
  }

  root.Speech = { Ear, Meter, Mouth, Mic };
})(window);
