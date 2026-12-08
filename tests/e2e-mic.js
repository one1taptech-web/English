// Checks the "AI listens to recorded clips" mode (used on iPhone/Safari) with a fake microphone
// that plays a looping voice-like sound: ~1.3s of "speech", then ~4s of silence.
// Run: node tests/e2e-mic.js path/to/speech.wav
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const wav = path.resolve(process.argv[2]);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((q, r) => {
  const u = q.url.split('?')[0]; const f = path.join(root, u === '/' ? 'index.html' : u);
  fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'text/plain' }); r.end(d); } });
});
(async () => {
  await new Promise(r => server.listen(0, r));
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav, '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext(); await ctx.grantPermissions(['microphone']);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const calls = [];
  const said = ['I went to the market and bought vegetables', 'we use the um big spoon thing what do you call it', 'yes a ladle'];
  await page.addInitScript(() => {
    localStorage.setItem('tm_settings', JSON.stringify({ v: 2, listenMode: 'ai', patience: 0.8 }));
    sessionStorage.setItem('tm_keys', JSON.stringify({ geminiKey: 'test-key' }));
    window.__spoken = [];
    const synth = { speaking: false, cancel() {}, getVoices: () => [], speak(u) { if (u.text) window.__spoken.push(u.text); setTimeout(() => u.onstart && u.onstart(), 10); setTimeout(() => u.onend && u.onend(), 200); } };
    Object.defineProperty(window, 'speechSynthesis', { value: synth });
  });
  let clip = 0;
  await page.route('**/generativelanguage.googleapis.com/**', async route => {
    const body = JSON.parse(route.request().postData());
    const sys = body.systemInstruction.parts[0].text;
    const lastParts = body.contents[body.contents.length - 1].parts;
    const audio = lastParts.find(p => p.inlineData);
    const kind = audio ? 'transcribe' : sys.includes('coach') ? 'feedback' : 'chat';
    calls.push({ kind, text: lastParts[0].text, audioBytes: audio ? audio.inlineData.data.length : 0, mime: audio && audio.inlineData.mimeType, thinking: body.generationConfig.thinkingConfig });
    const json = o => route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] }) });
    if (kind === 'transcribe') {
      const text = said[Math.min(clip, said.length - 1)]; clip++;
      return json({ text, help: /call it/.test(text) ? { say: 'A ladle?', word: 'ladle', meaning: 'a big deep spoon' } : null });
    }
    if (kind === 'feedback') return json({ summary: 'Good', scores: { fluency: 7 }, sentences: [{ said: 'x', verdict: 'correct' }], words: [], strengths: [], focus: '', profile: {} });
    const reply = calls.filter(c => c.kind === 'chat').length === 1 ? 'Hi! How was your day?' : 'Oh nice! Tell me more.';
    const sse = 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }) + '\n\n';
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' }, body: sse });
  });
  const check = (c, m) => { if (!c) { console.error('FAIL -', m); process.exitCode = 1; } else console.log('ok -', m); };
  await page.goto('http://localhost:' + server.address().port + '/');
  await page.click('#startBtn');
  check(await page.evaluate(() => window.__talkmate.engine()) === 'ai', 'uses the recorded-clip engine');
  await page.waitForFunction(() => document.querySelectorAll('.msg.ai').length >= 2, null, { timeout: 25000 }).catch(() => {});
  const tr = calls.filter(c => c.kind === 'transcribe');
  check(tr.length >= 1 && tr[0].mime === 'audio/wav' && tr[0].audioBytes > 20000, 'voice clip recorded and sent as WAV (' + (tr[0] && tr[0].audioBytes) + ' bytes)');
  check(calls.filter(c => c.kind === 'chat')[1] && calls.filter(c => c.kind === 'chat')[1].text.includes('bought vegetables'), 'partner replies to what was heard');
  check(calls.every(c => c.kind !== 'chat' || c.thinking), 'thinking switched off for chat');
  await page.waitForSelector('.msg.note', { timeout: 25000 }).catch(() => {});
  check((await page.evaluate(() => window.__spoken)).includes('A ladle?'), 'word help spoken from the clip');
  await page.click('#endBtn');
  await page.waitForSelector('.sent', { timeout: 8000 }).catch(() => {});
  check(await page.isVisible('.sent'), 'feedback shown');
  console.log('warnings on screen:', JSON.stringify(await page.textContent('#warn')));
  check(errors.length === 0, 'no page errors ' + errors.join('; '));
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
