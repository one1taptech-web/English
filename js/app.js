/* Talkmate: the conversation controller and UI. */
(function () {
  'use strict';
  const L = window.TalkLogic, P = window.Prompts, { Ear, Meter, Mouth, Mic } = window.Speech;
  const $ = s => document.querySelector(s);
  const now = () => performance.now();

  /* ---------------- storage ---------------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('tm_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('tm_' + k, JSON.stringify(v)); } catch (e) {} }
  };
  const DEFAULTS = {
    v: 2, provider: 'gemini', geminiKey: '', chatModel: 'gemini-flash-lite-latest', fastModel: 'gemini-flash-lite-latest', listenMode: 'auto',
    groqKey: '', groqChatModel: 'llama-3.3-70b-versatile', groqFastModel: 'llama-3.1-8b-instant',
    lang: 'en-IN', voice: '', rate: 1, patience: 1.4, headphones: false, partner: 'Maya', userName: '', scenario: 'chat'
  };
  /* API keys are kept apart from other settings. By default they live in sessionStorage,
     so they are forgotten when the tab closes; "remember" moves them to localStorage. */
  const KEYS = ['geminiKey', 'groqKey'];
  const secrets = {
    load() {
      try { return JSON.parse(sessionStorage.getItem('tm_keys') || localStorage.getItem('tm_keys') || '{}'); } catch (e) { return {}; }
    },
    remembered() { try { return !!localStorage.getItem('tm_keys'); } catch (e) { return false; } },
    save(keys, remember) {
      try {
        sessionStorage.removeItem('tm_keys'); localStorage.removeItem('tm_keys');
        if (!keys.geminiKey && !keys.groqKey) return;
        (remember ? localStorage : sessionStorage).setItem('tm_keys', JSON.stringify(keys));
      } catch (e) {}
    }
  };
  const stored = store.get('settings', {});
  if (!stored.v) { // first version defaulted to a model with a tiny free daily limit
    if (stored.chatModel === 'gemini-flash-latest') delete stored.chatModel;
    stored.v = 2;
  }
  const legacy = { geminiKey: stored.geminiKey || '', groqKey: stored.groqKey || '' };
  KEYS.forEach(k => delete stored[k]);
  let cfg = Object.assign({}, DEFAULTS, stored, secrets.load());
  if (legacy.geminiKey || legacy.groqKey) { // older version kept keys with settings: move them
    Object.assign(cfg, legacy);
    secrets.save({ geminiKey: cfg.geminiKey, groqKey: cfg.groqKey }, true);
  }
  function saveCfg() {
    const plain = Object.assign({}, cfg);
    KEYS.forEach(k => delete plain[k]);
    store.set('settings', plain);
  }
  saveCfg();
  let profile = store.get('profile', { level: '', interests: [], patterns: [], vocab: [] });
  let sessions = store.get('sessions', []);

  /* ---------------- state ---------------- */
  const S = {
    state: 'idle', history: [], log: [], turn: null, abort: null, streaming: false,
    endTimer: null, helpTimer: null, helpInFlight: false, helpSpeaking: false,
    liveEl: null, aiEl: null, session: null, segSeq: 0, segNext: 1, segResults: {}, pending: 0
  };
  const mouth = new Mouth();
  const meter = new Meter();
  let ear = null, mic = null;
  // 'browser': the browser writes down speech live (Chrome, Edge).
  // 'ai': we record clips at your pauses and the AI writes them down (iPhone, iPad, Safari, Firefox).
  let engine = 'browser';
  function pickEngine() {
    if (cfg.listenMode === 'browser' && Ear.supported()) return 'browser';
    if (cfg.listenMode === 'ai' && Mic.supported()) return 'ai';
    const ua = navigator.userAgent;
    const apple = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const safari = /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Edg|Android/.test(ua);
    if (Ear.supported() && !apple && !safari) return 'browser';
    return Mic.supported() ? 'ai' : (Ear.supported() ? 'browser' : 'none');
  }
  const levelSrc = () => (engine === 'ai' ? mic : meter);

  function newTurn() {
    return { final: '', interim: '', startedAt: 0, lastAt: 0, helpDoneAt: -1, helpPending: null, helpSince: 0, waited: false, helped: [] };
  }
  S.turn = newTurn();
  const turnText = () => (S.turn.final + ' ' + S.turn.interim).replace(/\s+/g, ' ').trim();

  /* ---------------- UI helpers ---------------- */
  const STATUS = {
    idle: () => 'Ready when you are',
    listening: () => 'Listening… take your time',
    thinking: () => cfg.partner + ' is thinking…',
    speaking: () => cfg.partner + ' is talking',
    reviewing: () => 'Preparing your feedback…'
  };
  function setState(s) {
    S.state = s;
    document.body.dataset.state = s;
    $('#status').textContent = STATUS[s] ? STATUS[s]() : s;
    const live = s !== 'idle' && s !== 'reviewing';
    $('#startBtn').hidden = live;
    $('#endBtn').hidden = !live;
    $('#interruptBtn').hidden = s !== 'speaking';
    $('#scenario').disabled = live;
  }
  // Problems stay on screen (newest first) so one message can't hide another.
  let warnings = [];
  function warn(msg) {
    if (!msg) warnings = [];
    else warnings = [msg].concat(warnings.filter(w => w !== msg)).slice(0, 3);
    const w = $('#warn'); w.textContent = warnings.join('\n\n'); w.hidden = !warnings.length;
  }

  function bubble(role, text, cls) {
    $('#emptyLog').hidden = true;
    const el = document.createElement('div');
    el.className = 'msg ' + role + (cls ? ' ' + cls : '');
    if (role !== 'note') {
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = role === 'user' ? (cfg.userName || 'You') : cfg.partner;
      el.appendChild(who);
    }
    const p = document.createElement('p');
    p.textContent = text;
    el.appendChild(p);
    const log = $('#log');
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }
  function setBubble(el, text) { el.querySelector('p').textContent = text; const log = $('#log'); log.scrollTop = log.scrollHeight; }

  function renderLive(text) {
    if (!S.liveEl) S.liveEl = bubble('user', text, 'live');
    else setBubble(S.liveEl, text);
  }

  /* ---------------- listening ---------------- */
  function makeEar() {
    ear = new Ear({
      lang: cfg.lang,
      onFinal: t => { if (!acceptingSpeech()) return; S.turn.final += ' ' + t; S.turn.interim = ''; activity(); },
      onInterim: t => { if (!acceptingSpeech()) return; S.turn.interim = t; if (t.trim()) activity(); },
      onError: e => {
        if (e === 'not-allowed' || e === 'service-not-allowed' || e === 'audio-capture' || e === 'network') {
          // The browser's recognizer won't work here: switch to recording clips for the AI to write down.
          if (Mic.supported() && engine === 'browser') { switchToMic(); return; }
          warn(e === 'network' ? 'Speech recognition needs an internet connection.' : MIC_BLOCKED);
        }
      }
    });
  }
  const MIC_BLOCKED = 'Microphone access is blocked. On iPhone: tap "aA" in the address bar → Website Settings → Microphone → Allow (or Settings app → Apps → Safari → Microphone). On a computer: click the icon left of the address. Then press Start again. You can also type below.';

  function makeMic() {
    mic = new Mic({
      pauseMs: 850,
      onVoice: () => {
        if (S.state === 'idle' || S.state === 'reviewing') return;
        if (S.state === 'speaking') { if (cfg.headphones) bargeIn(); else return; }
        if (S.state === 'thinking') { abandonReply(); setState('listening'); }
        clearTimeout(S.endTimer);
        const t = now();
        if (!S.turn.startedAt) S.turn.startedAt = t;
        S.turn.lastAt = t;
        renderLive((turnText() + ' …').trim());
      },
      onSegment: audio => {
        if (S.state === 'idle' || S.state === 'reviewing') return;
        const seq = ++S.segSeq;
        S.pending++;
        const lastAi = S.log.filter(m => m.role === 'ai').pop();
        window.LLM.transcribe(cfg, { audio, system: P.TRANSCRIBE_SYSTEM, prompt: P.transcribePrompt(turnText(), lastAi && lastAi.text) })
          .then(r => { S.segResults[seq] = r; })
          .catch(e => { S.segResults[seq] = { text: '', help: null }; warn('Couldn\'t write down what you said: ' + e.message); })
          .finally(() => { S.pending--; drainSegments(); });
      },
      onError: e => warn(e === 'not-allowed' ? MIC_BLOCKED : 'The microphone could not be started (' + e + '). You can type below.')
    });
  }
  // Clips can come back out of order: add them to your turn in the order you spoke them.
  function drainSegments() {
    while (S.segResults[S.segNext]) {
      const r = S.segResults[S.segNext];
      delete S.segResults[S.segNext]; S.segNext++;
      if (S.state === 'idle' || S.state === 'reviewing') continue;
      if (r.text) { S.turn.final += ' ' + r.text; activity(); }
      if (r.help && S.state === 'listening') deliverHelp(r.help);
    }
    if (!S.pending && S.state === 'listening') {
      if (turnText()) { renderLive(turnText()); scheduleEnd(); }
      else if (S.liveEl) { S.liveEl.remove(); S.liveEl = null; }
    }
  }
  async function switchToMic() {
    if (ear) { ear.stop(); ear = null; }
    meter.stop();
    engine = 'ai';
    if (!mic) makeMic();
    if (S.state === 'listening' || (S.state === 'speaking' && cfg.headphones)) await mic.start();
  }
  // Without headphones the mic would hear the partner's voice, so ignore it while they talk.
  function acceptingSpeech() {
    if (S.state === 'idle' || S.state === 'reviewing') return false;
    if ((S.state === 'speaking' || S.helpSpeaking) && !cfg.headphones) return false;
    return true;
  }
  function pauseEar() {
    if (cfg.headphones) return;
    if (engine === 'ai') { if (mic) mic.pause(true); return; }
    if (!ear) return;
    if (S.turn.interim) { S.turn.final += ' ' + S.turn.interim; S.turn.interim = ''; }
    ear.stop();
  }
  function resumeEar() {
    if (S.state === 'idle' || S.state === 'reviewing') return;
    if (engine === 'ai') { if (mic && !mic.running) mic.resume(); return; }
    if (ear && !ear.running) ear.start();
  }

  function activity() {
    const text = turnText();
    if (!text) return;
    const t = now();
    if (!S.turn.startedAt) S.turn.startedAt = t;
    S.turn.lastAt = t;
    if (S.state === 'speaking') {
      if (cfg.headphones && L.countWords(text) >= 2) bargeIn(); else return;
    }
    if (S.state === 'thinking') {
      // They kept talking after a pause: drop the half-made reply and keep listening.
      abandonReply();
      setState('listening');
    }
    renderLive(text);
    // When the AI writes down your clips it also spots when you're stuck; otherwise listen for the phrases.
    if (!(engine === 'ai' && cfg.provider === 'gemini')) checkHelp(text);
    scheduleEnd();
  }

  function scheduleEnd(extra) {
    clearTimeout(S.endTimer);
    if (S.state !== 'listening') return;
    const text = turnText();
    if (!text) return;
    let d = L.endOfTurnDelay(text, cfg.patience);
    if (S.turn.waited) d *= 1.6;
    // Count the silence that already passed while your words were being written down.
    const src = levelSrc();
    if (src && src.ok && src.lastVoiceAt) d = Math.max(250, d - (now() - src.lastVoiceAt));
    S.endTimer = setTimeout(checkEnd, d + (extra || 0));
  }
  function checkEnd() {
    if (S.state !== 'listening' || !turnText()) return;
    const quietFor = now() - S.turn.lastAt;
    // Still making sounds ("ummm…") that the recognizer doesn't write down? Keep waiting (up to a limit).
    const src = levelSrc();
    if (src && src.ok && now() - src.lastVoiceAt < 450 && quietFor < 9000) { S.endTimer = setTimeout(checkEnd, 350); return; }
    if (S.pending || S.helpInFlight || S.helpSpeaking || S.turn.helpPending) { S.endTimer = setTimeout(checkEnd, 300); return; }
    endTurn();
  }

  function endTurn() {
    const text = turnText();
    if (!text) return;
    clearTimeout(S.endTimer); clearTimeout(S.helpTimer);
    setState('thinking');
    respond(text, !S.turn.waited);
  }

  /* ---------------- word help ---------------- */
  function checkHelp(text) {
    const h = L.lastHelpTrigger(text);
    if (!h || h.index <= S.turn.helpDoneAt) return;
    if (!S.turn.helpPending) S.turn.helpSince = now();
    S.turn.helpPending = h;
    clearTimeout(S.helpTimer);
    // Wait for a short breath so we catch their description, but never longer than ~2.5s.
    const delay = Math.max(0, Math.min(650, 2500 - (now() - S.turn.helpSince)));
    S.helpTimer = setTimeout(fireHelp, delay);
  }
  async function fireHelp() {
    const h = S.turn.helpPending;
    if (!h || S.state !== 'listening') return;
    S.turn.helpPending = null;
    S.turn.helpDoneAt = h.index;
    const text = turnText();
    S.helpInFlight = true;
    document.body.classList.add('helping');
    $('#status').textContent = 'Finding the word…';
    try {
      const raw = await window.LLM.complete(cfg, {
        fast: true, json: true, temperature: 0.4, maxTokens: 150,
        system: P.WORD_HELP_SYSTEM, messages: [{ role: 'user', text: P.wordHelpUser(text) }]
      });
      deliverHelp(L.parseJSON(raw) || { say: raw.trim().slice(0, 80) });
    } catch (e) {
      if (e.name !== 'AbortError') warn('Word help failed: ' + e.message);
    } finally {
      S.helpInFlight = false;
      document.body.classList.remove('helping');
      if (S.state === 'listening') $('#status').textContent = STATUS.listening();
    }
  }
  function deliverHelp(j) {
    if (!j || !j.say || S.state !== 'listening') return;
    S.helpSpeaking = true;
    pauseEar();
    mouth.say(j.say, { rate: cfg.rate * 1.05 });
    bubble('note', j.word ? 'Word help: “' + j.word + '”' + (j.meaning ? ' — ' + j.meaning : '') : j.say);
    if (j.word) {
      S.turn.helped.push(j.word);
      S.session.helps.push({ word: j.word, meaning: j.meaning || '' });
      addChip(j.word, j.meaning);
    }
  }
  function addChip(word, meaning) {
    $('#helpedBox').hidden = false;
    const c = document.createElement('span');
    c.className = 'chip'; c.textContent = word; c.title = meaning || '';
    $('#chips').appendChild(c);
  }

  /* ---------------- partner replies ---------------- */
  function cancelReply() {
    if (S.abort) S.abort.abort();
    S.abort = null; S.streaming = false;
  }
  // Stop the partner mid-reply, keeping what they already said in the conversation.
  function abandonReply() {
    cancelReply();
    if (S.aiEl) {
      S.aiEl.classList.add('cut');
      const said = (S.replyText || '').trim();
      if (said) { S.history.push({ role: 'assistant', text: said + ' —' }); S.log.push({ role: 'ai', text: said + ' —' }); }
      S.aiEl = null;
    }
    S.replyText = '';
  }
  function bargeIn() {
    mouth.stop();
    abandonReply();
    setState('listening');
    resumeEar();
  }

  function speak(sentence) {
    if (S.state !== 'speaking') { setState('speaking'); pauseEar(); }
    mouth.say(sentence, { rate: cfg.rate });
  }

  mouth.onIdle = () => {
    if (S.helpSpeaking) {
      S.helpSpeaking = false;
      resumeEar();
      S.turn.lastAt = now();
      scheduleEnd(cfg.patience * 1000); // give them time to use the word
      return;
    }
    if (S.state === 'speaking' && !S.streaming) finishSpeaking();
  };
  function finishSpeaking() {
    S.aiEl = null;
    setState('listening');
    resumeEar();
  }

  function commitUserTurn(text) {
    if (S.liveEl) { S.liveEl.classList.remove('live'); setBubble(S.liveEl, text); }
    else bubble('user', text);
    S.liveEl = null;
    S.log.push({ role: 'user', text });
    S.session.userWords += L.countWords(text);
    S.session.fillers += L.countFillers(text);
    if (S.turn.startedAt) S.session.speakMs += Math.max(800, S.turn.lastAt - S.turn.startedAt);
    S.turn = newTurn();
  }

  async function respond(text, allowWait, opening) {
    cancelReply();
    const ctrl = new AbortController();
    S.abort = ctrl;
    S.streaming = true;
    const helped = S.turn.helped.length ? ' [you just helped me with the word: ' + S.turn.helped.join(', ') + ']' : '';
    const userMsg = opening ? null : { role: 'user', text: text + helped };
    const msgs = S.history.slice(-30).concat(userMsg ? [userMsg] : []);
    const system = P.chatSystem({ partner: cfg.partner, scenario: S.session.scenario, profile, allowWait, userName: cfg.userName });
    let full = '', spokenTo = 0, committed = !!opening;
    const begin = () => {
      committed = true;
      commitUserTurn(text);
      S.history.push(userMsg);
    };
    try {
      for await (const chunk of window.LLM.stream(cfg, { system, messages: msgs, signal: ctrl.signal, maxTokens: 300 })) {
        if (ctrl.signal.aborted) return;
        full += chunk;
        if (!committed) {
          if (full.trim().length < 4) continue; // might be the "…" (keep listening) signal
          begin();
        }
        if (!S.aiEl) S.aiEl = bubble('ai', '');
        S.replyText = full;
        setBubble(S.aiEl, full.trim());
        const { sentences, rest } = L.takeSentences(full.slice(spokenTo));
        sentences.forEach(speak);
        spokenTo = full.length - rest.length;
      }
      if (ctrl.signal.aborted) return;
      const t = full.trim();
      if (!committed) {
        if (allowWait && (L.isWaitSignal(t) || !t)) {
          // The partner decided they hadn't finished: keep listening, wait a little longer next time.
          S.streaming = false; S.abort = null;
          S.turn.waited = true;
          setState('listening');
          resumeEar();
          scheduleEnd();
          return;
        }
        if (!t) throw new Error('The AI returned an empty reply. Try again, or pick another model in Settings.');
        begin();
        if (!S.aiEl) S.aiEl = bubble('ai', t);
      }
      const rest = full.slice(spokenTo).trim();
      if (rest) speak(rest);
      S.history.push({ role: 'assistant', text: t });
      S.log.push({ role: 'ai', text: t });
      S.replyText = '';
      S.session.aiWords += L.countWords(t);
      S.streaming = false; S.abort = null;
      if (!mouth.speaking) finishSpeaking();
    } catch (e) {
      if (e.name === 'AbortError' || ctrl.signal.aborted) return;
      S.streaming = false; S.abort = null;
      warn(e.message || String(e));
      if (S.state !== 'idle') { setState('listening'); resumeEar(); }
    }
  }

  /* ---------------- session lifecycle ---------------- */
  async function start() {
    warn('');
    if (!window.LLM.hasKey(cfg)) { showSetup(true); $('#setupKey').focus(); return; }
    engine = pickEngine();
    const typedOnly = engine === 'none';
    if (typedOnly) warn('This browser can\'t use the microphone. Try Chrome, Edge or Safari; for now you can type below.');
    if (engine === 'ai') { if (!mic) makeMic(); mic.prime(); } // inside the tap, so phones allow audio
    S.session = { scenario: $('#scenario').value, startedAt: Date.now(), helps: [], userWords: 0, aiWords: 0, fillers: 0, speakMs: 0 };
    cfg.scenario = S.session.scenario; saveCfg();
    S.history = [{ role: 'user', text: '(The call has just connected. Say hello and start the conversation naturally, in one or two short sentences.)' }];
    S.log = []; S.turn = newTurn(); S.liveEl = null; S.aiEl = null;
    S.segSeq = 0; S.segNext = 1; S.segResults = {}; S.pending = 0;
    $('#log').querySelectorAll('.msg').forEach(n => n.remove());
    $('#emptyLog').hidden = false;
    $('#chips').innerHTML = ''; $('#helpedBox').hidden = true;
    mouth.voice = Mouth.bestVoice(cfg.voice); mouth.rate = cfg.rate;
    // Unlock speech output inside the click (some browsers require it).
    try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (e) {}
    if (engine === 'browser') { await meter.start(); makeEar(); }
    if (engine === 'ai') { // ask for the microphone now, then let go of it until it's your turn
      const ok = await mic.start();
      if (ok && !cfg.headphones) mic.pause(false);
    }
    setState('thinking');
    animateOrb();
    respond('', false, true);
  }

  function stopAll() {
    clearTimeout(S.endTimer); clearTimeout(S.helpTimer);
    cancelReply(); mouth.stop();
    if (ear) ear.stop();
    if (mic) mic.stop();
    meter.stop();
    S.helpSpeaking = false; S.helpInFlight = false;
  }

  async function end() {
    stopAll();
    if (S.liveEl && turnText()) commitUserTurn(turnText());
    const userTurns = S.log.filter(m => m.role === 'user');
    if (!userTurns.length) { setState('idle'); warn('You ended before saying anything, so there\'s nothing to review yet.'); return; }
    setState('reviewing');
    const ses = S.session;
    const minutes = (Date.now() - ses.startedAt) / 60000;
    const metrics = {
      minutes: Math.max(0.1, minutes),
      words: ses.userWords,
      wpm: ses.speakMs > 5000 ? Math.round(ses.userWords / (ses.speakMs / 60000)) : null,
      share: Math.round(100 * ses.userWords / Math.max(1, ses.userWords + ses.aiWords)),
      helps: ses.helps.length,
      fillers: ses.fillers
    };
    showView('feedback');
    $('#fbLoading').hidden = false; $('#fbBody').hidden = true;
    $('#fbTitle').textContent = 'Your feedback'; $('#fbSummary').textContent = '';
    $('#fbDate').textContent = new Date().toLocaleString() + ' · ' + P.SCENARIOS[ses.scenario].label;
    let fb = null;
    try {
      const raw = await window.LLM.complete(cfg, {
        json: true, temperature: 0.3, maxTokens: 6000,
        system: P.FEEDBACK_SYSTEM, messages: [{ role: 'user', text: P.feedbackUser(S.log) }]
      });
      fb = L.parseJSON(raw);
      if (!fb) throw new Error('The feedback came back in an unexpected format.');
    } catch (e) {
      fb = { summary: 'Feedback could not be generated: ' + e.message + ' Your transcript is saved; you can try again from Progress.', scores: {}, sentences: [], words: [], strengths: [], focus: '' };
      fb.failed = true;
    }
    const record = { id: Date.now(), date: new Date().toISOString(), scenario: ses.scenario, metrics, fb, log: S.log, helps: ses.helps };
    if (!fb.failed) learn(fb, ses.helps);
    sessions.unshift(record); sessions = sessions.slice(0, 40); store.set('sessions', sessions);
    renderFeedback(record);
    setState('idle');
  }

  function learn(fb, helps) {
    const p = fb.profile || {};
    const uniq = (arr, max) => Array.from(new Set(arr.filter(Boolean).map(s => String(s).trim()))).slice(-max);
    if (p.level) profile.level = p.level;
    profile.interests = uniq((profile.interests || []).concat(p.interests || []), 15);
    profile.patterns = uniq((profile.patterns || []).concat(p.patterns || []), 10);
    const vocab = profile.vocab || [];
    const add = (w, m, ex) => { if (w && !vocab.some(v => v.word.toLowerCase() === String(w).toLowerCase())) vocab.push({ word: String(w), meaning: m || '', example: ex || '' }); };
    helps.forEach(h => add(h.word, h.meaning));
    (fb.words || []).forEach(w => add(w.word, w.meaning, w.example));
    profile.vocab = vocab.slice(-60);
    store.set('profile', profile);
  }

  /* ---------------- feedback rendering ---------------- */
  const VERDICT = { correct: 'Correct', polish: 'Correct, but…', fix: 'Fix' };
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function renderFeedback(rec) {
    const fb = rec.fb || {}, m = rec.metrics || {};
    $('#fbLoading').hidden = true; $('#fbBody').hidden = false;
    $('#fbDate').textContent = new Date(rec.date).toLocaleString() + ' · ' + (P.SCENARIOS[rec.scenario] || P.SCENARIOS.chat).label;
    $('#fbSummary').textContent = fb.summary || '';
    const sc = $('#fbScores'); sc.innerHTML = '';
    [['fluency', 'Fluency'], ['grammar', 'Grammar'], ['vocabulary', 'Vocabulary'], ['confidence', 'Confidence']].forEach(([k, label]) => {
      const v = Number((fb.scores || {})[k]);
      if (!v) return;
      const box = el('div', 'score');
      box.append(el('span', 'label', label), el('b', null, v + '/10'));
      const bar = el('div', 'bar'); const fill = el('i'); fill.style.width = Math.max(0, Math.min(10, v)) * 10 + '%'; bar.append(fill);
      box.append(bar); sc.append(box);
    });
    const mt = $('#fbMetrics'); mt.innerHTML = '';
    [[(m.minutes || 0).toFixed(1), 'minutes'], [m.words, 'words you spoke'], [m.wpm || '–', 'words per minute'],
     [(m.share || 0) + '%', 'of the talking was you'], [m.helps, 'word lookups'], [m.fillers, 'fillers (um, you know…)']]
      .forEach(([v, l]) => { const d = el('div', 'metric'); d.append(el('b', null, String(v)), el('span', null, l)); mt.append(d); });
    const list = $('#fbSentences'); list.innerHTML = '';
    (fb.sentences || []).forEach(s => {
      const v = VERDICT[s.verdict] ? s.verdict : 'correct';
      const card = el('div', 'sent ' + v);
      card.append(el('span', 'tag ' + v, VERDICT[v]), el('p', 'said', s.said || ''));
      if (s.better && v !== 'correct') card.append(el('p', 'better', s.better));
      if (s.why) card.append(el('p', 'why', s.why));
      list.append(card);
    });
    if (!(fb.sentences || []).length) list.append(el('p', 'muted', fb.failed ? '' : 'No sentences to review.'));
    $('#fbFocus').textContent = fb.focus || '';
    $('#fbFocusCard').hidden = !fb.focus;
    const st = $('#fbStrengths'); st.innerHTML = '';
    (fb.strengths || []).forEach(s => st.append(el('li', null, s)));
    const w = $('#fbWords'); w.innerHTML = '';
    const allWords = (rec.helps || []).map(h => ({ word: h.word, meaning: h.meaning, example: '', asked: true })).concat(fb.words || []);
    allWords.forEach(x => {
      const d = el('div', 'word');
      d.append(el('b', null, x.word), el('span', null, (x.asked ? 'You asked for this: ' : '') + (x.meaning || '')));
      if (x.example) d.append(el('i', null, '“' + x.example + '”'));
      w.append(d);
    });
    $('#copyBtn').onclick = () => copyFeedback(rec);
  }

  function copyFeedback(rec) {
    const fb = rec.fb || {};
    const lines = ['Talkmate feedback – ' + new Date(rec.date).toLocaleString(), '', fb.summary || ''];
    if (fb.scores) lines.push('', 'Scores: ' + Object.entries(fb.scores).map(([k, v]) => k + ' ' + v + '/10').join(', '));
    lines.push('');
    (fb.sentences || []).forEach(s => {
      lines.push('[' + (VERDICT[s.verdict] || 'Correct') + '] ' + s.said);
      if (s.better && s.verdict !== 'correct') lines.push('   → ' + s.better);
      if (s.why) lines.push('   ' + s.why);
    });
    if (fb.focus) lines.push('', 'Practise next: ' + fb.focus);
    const txt = lines.join('\n');
    const done = () => { $('#copyBtn').textContent = 'Copied'; setTimeout(() => { $('#copyBtn').textContent = 'Copy feedback'; }, 1500); };
    navigator.clipboard.writeText(txt).then(done, () => { warn('Copy was blocked by the browser.'); });
  }

  /* ---------------- progress view ---------------- */
  function renderHistory() {
    const done = sessions.filter(s => s.fb && !s.fb.failed);
    const total = sessions.reduce((a, s) => a + ((s.metrics && s.metrics.minutes) || 0), 0);
    $('#histLede').textContent = sessions.length
      ? sessions.length + ' conversation' + (sessions.length > 1 ? 's' : '') + ', ' + Math.round(total) + ' minutes of speaking practice.'
      : 'No conversations yet. Your progress will show here after your first session.';
    const trend = $('#trend'); trend.innerHTML = '';
    done.slice(0, 12).reverse().forEach(s => {
      const sc = s.fb.scores || {};
      const vals = ['fluency', 'grammar', 'vocabulary', 'confidence'].map(k => Number(sc[k]) || 0).filter(Boolean);
      const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
      const col = el('div', 'tcol');
      const bar = el('div', 'tbar'); bar.style.height = avg * 10 + '%'; bar.title = avg.toFixed(1) + '/10';
      col.append(el('b', null, avg.toFixed(1)), bar, el('span', null, new Date(s.date).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })));
      trend.append(col);
    });
    trend.hidden = !done.length;
    const list = $('#sessions'); list.innerHTML = '';
    sessions.forEach(s => {
      const b = el('button', 'session');
      b.type = 'button';
      b.append(el('b', null, (P.SCENARIOS[s.scenario] || P.SCENARIOS.chat).label),
        el('span', null, new Date(s.date).toLocaleString() + ' · ' + ((s.metrics && s.metrics.minutes) || 0).toFixed(1) + ' min'));
      b.onclick = () => { showView('feedback'); renderFeedback(s); };
      list.append(b);
    });
    const mem = $('#memory'); mem.innerHTML = '';
    const rows = [['Level', profile.level], ['Interests', (profile.interests || []).join(', ')], ['Working on', (profile.patterns || []).join('; ')]];
    rows.forEach(([k, v]) => { if (v) { const p = el('p'); p.append(el('b', null, k + ': '), document.createTextNode(v)); mem.append(p); } });
    if (!mem.children.length) mem.append(el('p', 'muted', 'Nothing yet. Your partner learns about you after each feedback.'));
    const wb = $('#wordbank'); wb.innerHTML = '';
    (profile.vocab || []).slice().reverse().slice(0, 30).forEach(v => {
      const d = el('div', 'word'); d.append(el('b', null, v.word), el('span', null, v.meaning || '')); wb.append(d);
    });
    if (!wb.children.length) wb.append(el('p', 'muted', 'Words you look up and learn will collect here.'));
  }

  /* ---------------- views & settings ---------------- */
  function showView(v) {
    document.body.dataset.view = v;
    $('#talkView').hidden = v !== 'talk';
    $('#feedbackView').hidden = v !== 'feedback';
    $('#historyView').hidden = v !== 'history';
    if (v === 'history') renderHistory();
    window.scrollTo(0, 0);
  }
  function showSetup(show) { $('#setup').hidden = !show; $('#hint').hidden = show; }

  function fillVoices() {
    const sel = $('#sVoice'); sel.innerHTML = '';
    const vs = Mouth.voices();
    const best = Mouth.bestVoice(cfg.voice);
    if (!vs.length) { sel.append(new Option('Browser default', '')); return; }
    vs.forEach(v => sel.append(new Option(v.name + ' (' + v.lang + ')', v.name, false, best && v.name === best.name)));
  }
  function openSettings() {
    fillVoices();
    $('#sPartner').value = cfg.partner; $('#sName').value = cfg.userName;
    $('#sRate').value = cfg.rate; $('#sRateOut').textContent = cfg.rate + '×';
    $('#sLang').value = cfg.lang;
    $('#sPatience').value = cfg.patience; $('#sPatOut').textContent = cfg.patience + 's';
    $('#sHeadphones').checked = cfg.headphones;
    $('#sListen').value = cfg.listenMode; $('#testOut').textContent = '';
    $('#sProvider').value = cfg.provider;
    $('#sGeminiKey').value = cfg.geminiKey; $('#sChatModel').value = cfg.chatModel; $('#sFastModel').value = cfg.fastModel;
    $('#sRemember').checked = secrets.remembered();
    $('#sGroqKey').value = cfg.groqKey; $('#sGroqChat').value = cfg.groqChatModel; $('#sGroqFast').value = cfg.groqFastModel;
    syncProvider();
    $('#settings').showModal();
  }
  function syncProvider() {
    document.querySelectorAll('[data-prov]').forEach(d => { d.hidden = d.dataset.prov !== $('#sProvider').value; });
  }
  function saveSettings() {
    const v = id => $(id).value.trim();
    Object.assign(cfg, {
      partner: v('#sPartner') || 'Maya', userName: v('#sName'), voice: $('#sVoice').value,
      rate: Number($('#sRate').value), lang: $('#sLang').value, patience: Number($('#sPatience').value),
      headphones: $('#sHeadphones').checked, provider: $('#sProvider').value, listenMode: $('#sListen').value,
      geminiKey: v('#sGeminiKey'), chatModel: v('#sChatModel') || DEFAULTS.chatModel, fastModel: v('#sFastModel') || DEFAULTS.fastModel,
      groqKey: v('#sGroqKey'), groqChatModel: v('#sGroqChat') || DEFAULTS.groqChatModel, groqFastModel: v('#sGroqFast') || DEFAULTS.groqFastModel
    });
    saveCfg();
    secrets.save({ geminiKey: cfg.geminiKey, groqKey: cfg.groqKey }, $('#sRemember').checked);
    applyCfg();
  }
  function applyCfg() {
    $('#partnerInitial').textContent = (cfg.partner || 'M')[0].toUpperCase();
    showSetup(!window.LLM.hasKey(cfg));
    mouth.voice = Mouth.bestVoice(cfg.voice); mouth.rate = cfg.rate;
  }

  // Orb follows your voice level.
  function animateOrb() {
    const orb = $('#orb');
    const tick = () => {
      const lvl = S.state === 'listening' ? meter.level : 0;
      orb.style.setProperty('--lvl', lvl.toFixed(3));
      if (S.state !== 'idle') requestAnimationFrame(tick); else orb.style.setProperty('--lvl', 0);
    };
    tick();
  }

  /* ---------------- wire up ---------------- */
  {
    const sel = $('#scenario');
    Object.entries(P.SCENARIOS).forEach(([k, s]) => sel.append(new Option(s.label, k, false, k === cfg.scenario)));
    applyCfg();
    setState('idle');
    if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => { mouth.voice = Mouth.bestVoice(cfg.voice); };

    $('#startBtn').addEventListener('click', start);
    $('#endBtn').addEventListener('click', end);
    $('#interruptBtn').addEventListener('click', bargeIn);
    $('#againBtn').addEventListener('click', () => showView('talk'));
    $('#historyBtn').addEventListener('click', () => { if (S.state === 'idle') showView(document.body.dataset.view === 'history' ? 'talk' : 'history'); });
    $('#homeLink').addEventListener('click', e => { e.preventDefault(); if (S.state === 'idle') showView('talk'); });
    $('#settingsBtn').addEventListener('click', openSettings);
    $('#sProvider').addEventListener('change', syncProvider);
    $('#sRate').addEventListener('input', e => { $('#sRateOut').textContent = e.target.value + '×'; });
    $('#sPatience').addEventListener('input', e => { $('#sPatOut').textContent = e.target.value + 's'; });
    $('#testVoice').addEventListener('click', () => {
      const t = new Mouth(); t.voice = Mouth.bestVoice($('#sVoice').value); t.rate = Number($('#sRate').value);
      t.say('Hi! I\'m ' + ($('#sPartner').value || 'Maya') + '. Shall we have a chat?');
    });
    $('#settingsForm').addEventListener('submit', e => {
      if (e.submitter && e.submitter.value === 'save') saveSettings();
    });
    $('#testConn').addEventListener('click', async () => {
      const out = $('#testOut');
      const trial = Object.assign({}, cfg, {
        provider: $('#sProvider').value, geminiKey: $('#sGeminiKey').value.trim(), groqKey: $('#sGroqKey').value.trim(),
        chatModel: $('#sChatModel').value.trim() || DEFAULTS.chatModel, fastModel: $('#sFastModel').value.trim() || DEFAULTS.fastModel,
        groqChatModel: $('#sGroqChat').value.trim() || DEFAULTS.groqChatModel, groqFastModel: $('#sGroqFast').value.trim() || DEFAULTS.groqFastModel
      });
      if (!window.LLM.hasKey(trial)) { out.textContent = 'Paste your key first.'; return; }
      out.textContent = 'Testing…';
      const lines = [];
      for (const fast of [false, true]) {
        const name = fast ? (trial.provider === 'groq' ? trial.groqFastModel : trial.fastModel) : (trial.provider === 'groq' ? trial.groqChatModel : trial.chatModel);
        try {
          const t = await window.LLM.complete(trial, { fast, temperature: 0, maxTokens: 50, system: 'Reply with one short friendly sentence.', messages: [{ role: 'user', text: 'Say hello.' }] });
          lines.push('✓ ' + name + ' works: "' + t.trim().slice(0, 60) + '"');
        } catch (e) { lines.push('✗ ' + name + ': ' + e.message); }
      }
      out.textContent = lines.join('\n');
    });
    $('#forgetKey').addEventListener('click', () => {
      cfg.geminiKey = ''; cfg.groqKey = '';
      secrets.save({}, false);
      $('#sGeminiKey').value = ''; $('#sGroqKey').value = '';
      $('#forgetKey').textContent = 'Keys removed from this browser';
      applyCfg();
    });
    $('#resetData').addEventListener('click', () => {
      if ($('#resetData').dataset.armed) {
        // Wipe everything this app stored in this browser: keys, settings, history, memory.
        try {
          Object.keys(localStorage).filter(k => k.startsWith('tm_')).forEach(k => localStorage.removeItem(k));
          Object.keys(sessionStorage).filter(k => k.startsWith('tm_')).forEach(k => sessionStorage.removeItem(k));
        } catch (e) {}
        location.reload();
      } else { $('#resetData').dataset.armed = '1'; $('#resetData').textContent = 'Click again: this deletes everything'; }
    });
    $('#setupForm').addEventListener('submit', e => {
      e.preventDefault();
      const k = $('#setupKey').value.trim();
      if (!k) return;
      cfg.provider = 'gemini'; cfg.geminiKey = k; saveCfg();
      secrets.save({ geminiKey: cfg.geminiKey, groqKey: cfg.groqKey }, $('#setupRemember').checked);
      applyCfg();
      $('#setupKey').value = '';
    });
    $('#typeForm').addEventListener('submit', e => {
      e.preventDefault();
      const t = $('#typeInput').value.trim();
      if (!t || S.state === 'idle' || S.state === 'reviewing') return;
      $('#typeInput').value = '';
      if (S.state === 'speaking') bargeIn();
      if (S.state === 'thinking') { abandonReply(); setState('listening'); }
      S.turn.final += ' ' + t;
      S.turn.waited = true; // typed messages are always complete
      if (!S.turn.startedAt) S.turn.startedAt = S.turn.lastAt = now();
      renderLive(turnText());
      endTurn();
    });
    document.addEventListener('keydown', e => {
      if (e.code === 'Space' && S.state === 'speaking' && !/input|select|textarea/i.test(e.target.tagName)) { e.preventDefault(); bargeIn(); }
    });
  }

  // For automated tests only.
  window.__talkmate = { S, cfg, turnText, engine: () => engine };
})();
