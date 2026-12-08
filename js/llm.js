/* LLM access from the browser. Supports Google Gemini (free API key) and any
   OpenAI-compatible endpoint such as Groq (also has a free tier).
   messages: [{ role: 'user' | 'assistant', text }] */
(function (root) {
  'use strict';

  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
  const GROQ = 'https://api.groq.com/openai/v1/chat/completions';
  let geminiNoThinkingCfg = false; // set if a model rejects thinkingConfig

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

  async function errorText(res) {
    let msg = res.status + ' ' + res.statusText;
    try { const j = await res.json(); msg = (j.error && (j.error.message || j.error)) || msg; } catch (e) {}
    if (res.status === 400 && /api key/i.test(msg)) msg = 'Your API key was not accepted. Check it in Settings.';
    if (res.status === 429) msg = 'Free-tier rate limit reached. Wait a minute, or switch to a lighter model in Settings.';
    return String(msg);
  }

  async function geminiFetch(cfg, model, body, stream, signal) {
    const url = GEMINI + encodeURIComponent(model) + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
    const send = () => fetch(url, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
      body: JSON.stringify(body)
    });
    let res = await send();
    if (res.status === 400 && body.generationConfig.thinkingConfig) {
      const msg = await res.clone().text();
      if (/thinking/i.test(msg)) {
        geminiNoThinkingCfg = true;
        delete body.generationConfig.thinkingConfig;
        res = await send();
      }
    }
    if (!res.ok) throw new Error(await errorText(res));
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

  function geminiBody({ system, messages, json, temperature, maxTokens }) {
    messages = tidy(messages);
    const generationConfig = { temperature: temperature ?? 0.9, maxOutputTokens: maxTokens || 400 };
    if (json) generationConfig.responseMimeType = 'application/json';
    // Conversation needs speed, not deep reasoning.
    if (!geminiNoThinkingCfg) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] })),
      generationConfig
    };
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
    const res = await fetch(GROQ, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.groqKey },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(await errorText(res));
    return res;
  }

  function pickModel(cfg, fast) {
    if (cfg.provider === 'groq') return fast ? cfg.groqFastModel : cfg.groqChatModel;
    return fast ? cfg.fastModel : cfg.chatModel;
  }

  // Streams text chunks.
  async function* stream(cfg, opts) {
    const model = pickModel(cfg, opts.fast);
    if (cfg.provider === 'groq') {
      const res = await openaiFetch(cfg, openaiBody(model, opts, true), opts.signal);
      for await (const ev of readSSE(res)) {
        const t = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (t) yield t;
      }
    } else {
      const res = await geminiFetch(cfg, model, geminiBody(opts), true, opts.signal);
      for await (const ev of readSSE(res)) {
        const parts = ev.candidates && ev.candidates[0] && ev.candidates[0].content && ev.candidates[0].content.parts;
        if (parts) for (const p of parts) if (p.text && !p.thought) yield p.text;
      }
    }
  }

  async function complete(cfg, opts) {
    const model = pickModel(cfg, opts.fast);
    if (cfg.provider === 'groq') {
      const res = await openaiFetch(cfg, openaiBody(model, opts, false), opts.signal);
      const j = await res.json();
      return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
    const res = await geminiFetch(cfg, model, geminiBody(opts), false, opts.signal);
    const j = await res.json();
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    return parts.filter(p => !p.thought).map(p => p.text || '').join('');
  }

  function hasKey(cfg) { return cfg.provider === 'groq' ? !!cfg.groqKey : !!cfg.geminiKey; }

  root.LLM = { stream, complete, hasKey };
})(window);
