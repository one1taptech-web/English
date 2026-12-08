/* LLM access from the browser. Supports Google Gemini (free API key) and any
   OpenAI-compatible endpoint such as Groq (also has a free tier).
   messages: [{ role: 'user' | 'assistant', text }] */
(function (root) {
  'use strict';

  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
  const GROQ = 'https://api.groq.com/openai/v1';

  async function* readSSE(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data && data !== '[DONE]') {
            try { yield JSON.parse(data); } catch (e) { /* partial line */ }
          }
        }
      }
    }
  }

  async function errorText(res, model) {
    let msg = res.status + ' ' + res.statusText;
    try { const j = await res.json(); msg = (j.error && (j.error.message || j.error)) || msg; } catch (e) {}
    if (/api key not valid|api_key_invalid|invalid api key|invalid_api_key/i.test(msg) || res.status === 401 || res.status === 403) {
      msg = 'Your API key was not accepted (' + res.status + '). Check it in Settings, or create a new one.';
    } else if (res.status === 429) {
      msg = 'The free limit for "' + model + '" is used up for now. Wait a minute (or until tomorrow for the daily limit), or pick another model in Settings.';
    } else if (res.status === 404) {
      msg = 'The model "' + model + '" is not available for your key. Pick another model in Settings.';
    }
    return String(msg);
  }

  // Gemini models differ in how thinking is switched off; conversation needs speed, not reasoning.
  function thinkingFor(model) {
    if (noThinking[model]) return null;
    if (/gemma/i.test(model)) return null;
    if (/2\.5/.test(model)) return /pro/.test(model) ? { thinkingBudget: 128 } : { thinkingBudget: 0 };
    return { thinkingLevel: 'minimal' };
  }
  const noThinking = {};

  async function geminiFetch(cfg, model, body, stream, signal) {
    const url = GEMINI + encodeURIComponent(model) + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
    const send = () => fetch(url, {
      method: 'POST', signal, referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
      body: JSON.stringify(body)
    });
    let res = await send();
    if (res.status === 400 && body.generationConfig.thinkingConfig) {
      const msg = await res.clone().text();
      if (/thinking/i.test(msg)) {
        noThinking[model] = true;
        delete body.generationConfig.thinkingConfig;
        res = await send();
      }
    }
    if (!res.ok) throw new Error(await errorText(res, model));
    return res;
  }

  // Providers expect alternating roles: merge back-to-back messages from the same side.
  function tidy(messages) {
    const out = [];
    for (const m of messages) {
      if (!m || !m.text) continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) last.text += '\n' + m.text;
      else out.push({ role: m.role, text: m.text });
    }
    return out;
  }

  function geminiBody(model, { system, messages, json, temperature, maxTokens, audio }) {
    messages = tidy(messages);
    // Generous token limit: some models spend tokens on hidden thinking before answering.
    const generationConfig = { temperature: temperature ?? 0.9, maxOutputTokens: Math.max(1024, maxTokens || 0) };
    if (json) generationConfig.responseMimeType = 'application/json';
    const th = thinkingFor(model);
    if (th) generationConfig.thinkingConfig = th;
    const contents = messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] }));
    if (audio) contents[contents.length - 1].parts.push({ inlineData: { mimeType: 'audio/wav', data: audio } });
    return { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig };
  }

  // Explain an empty Gemini answer instead of failing silently.
  function emptyReason(ev) {
    const block = ev && ev.promptFeedback && ev.promptFeedback.blockReason;
    const fin = ev && ev.candidates && ev.candidates[0] && ev.candidates[0].finishReason;
    if (block) return 'Gemini blocked the request (' + block + ').';
    if (fin === 'MAX_TOKENS') return 'Gemini ran out of room before answering. Try another model in Settings.';
    if (fin && fin !== 'STOP') return 'Gemini stopped without an answer (' + fin + ').';
    return 'Gemini sent back an empty answer. Try again, or pick another model in Settings.';
  }

  function openaiBody(model, { system, messages, json, temperature, maxTokens }, stream) {
    messages = tidy(messages);
    const b = {
      model, stream, temperature: temperature ?? 0.9, max_tokens: maxTokens || 400,
      messages: [{ role: 'system', content: system }].concat(messages.map(m => ({ role: m.role, content: m.text })))
    };
    if (json) b.response_format = { type: 'json_object' };
    return b;
  }

  async function openaiFetch(cfg, body, signal) {
    const res = await fetch(GROQ + '/chat/completions', {
      method: 'POST', signal, referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.groqKey },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(await errorText(res, body.model));
    return res;
  }

  function pickModel(cfg, fast) {
    if (cfg.provider === 'groq') return fast ? cfg.groqFastModel : cfg.groqChatModel;
    return fast ? cfg.fastModel : cfg.chatModel;
  }

  // Streams text chunks. Throws if nothing at all came back.
  async function* stream(cfg, opts) {
    const model = pickModel(cfg, opts.fast);
    let got = false, last = null;
    if (cfg.provider === 'groq') {
      const res = await openaiFetch(cfg, openaiBody(model, opts, true), opts.signal);
      for await (const ev of readSSE(res)) {
        const t = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (t) { got = true; yield t; }
      }
      if (!got) throw new Error('The AI sent back an empty answer. Try again.');
    } else {
      const res = await geminiFetch(cfg, model, geminiBody(model, opts), true, opts.signal);
      for await (const ev of readSSE(res)) {
        last = ev;
        const parts = ev.candidates && ev.candidates[0] && ev.candidates[0].content && ev.candidates[0].content.parts;
        if (parts) for (const p of parts) if (p.text && !p.thought) { got = true; yield p.text; }
      }
      if (!got) throw new Error(emptyReason(last));
    }
  }

  async function complete(cfg, opts) {
    const model = pickModel(cfg, opts.fast);
    if (cfg.provider === 'groq') {
      const res = await openaiFetch(cfg, openaiBody(model, opts, false), opts.signal);
      const j = await res.json();
      const t = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
      if (!t) throw new Error('The AI sent back an empty answer. Try again.');
      return t;
    }
    const res = await geminiFetch(cfg, model, geminiBody(model, opts), false, opts.signal);
    const j = await res.json();
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    const t = parts.filter(p => !p.thought).map(p => p.text || '').join('');
    if (!t && !opts.allowEmpty) throw new Error(emptyReason(j));
    return t;
  }

  // Speech to text for one recorded clip (WAV, base64). Gemini also judges if the speaker is stuck.
  async function transcribe(cfg, { audio, system, prompt, signal }) {
    if (cfg.provider === 'groq') {
      const bin = atob(audio); const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: 'audio/wav' }), 'clip.wav');
      fd.append('model', cfg.groqSttModel || 'whisper-large-v3-turbo');
      fd.append('language', 'en');
      const res = await fetch(GROQ + '/audio/transcriptions', { method: 'POST', signal, referrerPolicy: 'no-referrer', headers: { Authorization: 'Bearer ' + cfg.groqKey }, body: fd });
      if (!res.ok) throw new Error(await errorText(res, 'whisper'));
      const j = await res.json();
      return { text: (j.text || '').trim(), help: null };
    }
    const raw = await complete(cfg, { fast: true, json: true, temperature: 0, maxTokens: 1024, system, audio, signal, allowEmpty: true,
      messages: [{ role: 'user', text: prompt }] });
    const j = window.TalkLogic.parseJSON(raw);
    return j ? { text: String(j.text || '').trim(), help: j.help && j.help.say ? j.help : null } : { text: raw.trim(), help: null };
  }

  function hasKey(cfg) { return cfg.provider === 'groq' ? !!cfg.groqKey : !!cfg.geminiKey; }

  root.LLM = { stream, complete, transcribe, hasKey };
})(window);
