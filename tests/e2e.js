// End-to-end check in headless Chromium with a fake microphone/recognizer and a mocked AI.
// Run: node tests/e2e.js   (needs Playwright; serves the folder itself)
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]) === '/' ? 'index.html' : q.url.split('?')[0]);
  fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'text/plain' }); r.end(d); } });
});

const FEEDBACK = { summary: 'Nice chat! You kept going and explained your ideas.', scores: { fluency: 7, grammar: 6, vocabulary: 6, confidence: 8 },
  sentences: [
    { said: 'I went to the market and bought vegetables.', verdict: 'correct', better: '', why: 'Natural and clear.' },
    { said: 'We use the big spoon thing.', verdict: 'polish', better: 'We use a ladle.', why: 'Use the exact word.' },
    { said: 'I like it because it is fresh.', verdict: 'fix', better: "I like it because it's fresh.", why: 'Contractions sound more natural.' }],
  words: [{ word: 'haggle', meaning: 'argue about a price', example: 'I always haggle at the market.' }],
  strengths: ['You told a clear story'], focus: 'Use contractions', profile: { level: 'intermediate', interests: ['cooking'], patterns: ['avoids contractions'] } };

(async () => {
  await new Promise(r => server.listen(0, r));
  const url = 'http://localhost:' + server.address().port + '/';
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const calls = [];
  await page.addInitScript(() => {
    localStorage.setItem('tm_settings', JSON.stringify({ geminiKey: 'test-key', patience: 0.8 }));
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('no mic in test'));
    class FakeRec { start() { window.__rec = this; } abort() { if (window.__rec === this) window.__rec = null; } stop() { this.abort(); } }
    window.webkitSpeechRecognition = window.SpeechRecognition = FakeRec;
    window.__say = async (text, isFinal) => {
      for (let i = 0; i < 40 && !window.__rec; i++) await new Promise(r => setTimeout(r, 50));
      const r = window.__rec; if (!r) throw new Error('recognizer not running');
      const res = [{ transcript: text }]; res.isFinal = isFinal;
      r.onresult({ resultIndex: 0, results: [res] }); return true;
    };
    window.__spoken = [];
    const synth = { speaking: false, cancel() {}, getVoices: () => [], speak(u) { if (u.text) window.__spoken.push(u.text); setTimeout(() => u.onstart && u.onstart(), 10); setTimeout(() => u.onend && u.onend(), 150); } };
    Object.defineProperty(window, 'speechSynthesis', { value: synth });
  });
  await page.route('**/generativelanguage.googleapis.com/**', async route => {
    const req = route.request(); const body = JSON.parse(req.postData());
    const sys = body.systemInstruction.parts[0].text;
    const last = body.contents[body.contents.length - 1].parts[0].text;
    calls.push({ kind: sys.includes('stuck for a word') ? 'help' : sys.includes('coach') ? 'feedback' : 'chat', last, t: Date.now() });
    if (req.url().includes('streamGenerateContent')) {
      let reply = 'Oh nice! What did you buy there?';
      if (calls.length === 1) reply = 'Hi! How was your day?';
      else if (/because$/.test(last.trim())) reply = '…';
      else if (/fresh/.test(last)) reply = 'Fresh food is the best. Do you cook every day?';
      const sse = reply.match(/.{1,8}/gs).map(c => 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: c }] } }] }) + '\n\n').join('');
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' }, body: sse });
    }
    const out = sys.includes('stuck for a word') ? { say: 'A ladle?', word: 'ladle', meaning: 'a big deep spoon for serving soup' } : FEEDBACK;
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }) });
  });

  const state = () => page.evaluate(() => document.body.dataset.state);
  const wait = ms => page.waitForTimeout(ms);
  const check = (cond, msg) => { if (!cond) { console.error('FAIL -', msg); process.exitCode = 1; } else console.log('ok -', msg); };

  await page.goto(url);
  check(await page.isHidden('#setup'), 'setup card hidden once a key exists');
  await page.click('#startBtn');
  await page.waitForFunction(() => document.body.dataset.state === 'listening');
  check((await page.evaluate(() => window.__spoken)).join(' ').includes('How was your day'), 'partner opens the conversation out loud');

  // 1. Pausing mid-sentence must NOT trigger a reply.
  await page.evaluate(() => __say('I went to the market and', false));
  await wait(1300);
  check(calls.length === 1 && await state() === 'listening', 'waits while you pause after "and" (no interruption)');
  await page.evaluate(() => __say('I went to the market and bought vegetables', true));
  await page.waitForFunction(() => document.querySelectorAll('.msg.ai').length >= 2, null, { timeout: 5000 }).catch(async e => { console.log(calls, await state(), await page.evaluate(() => [window.__talkmate.turnText(), !!window.__rec, document.querySelector('.warn').textContent, document.querySelectorAll('.msg.ai').length])); throw e; });
  check(calls[1] && calls[1].last.includes('bought vegetables'), 'replies once the sentence is complete');
  await page.waitForFunction(() => document.body.dataset.state === 'listening');

  // 2. Word help fires immediately, without ending your turn.
  const before = calls.length;
  await page.evaluate(() => __say('for soup we use the big spoon thing what do you call it', true));
  await page.waitForSelector('.msg.note', { timeout: 4000 });
  const helpCall = calls.find((c, i) => i >= before && c.kind === 'help');
  check(!!helpCall, 'word help request sent');
  check(calls.slice(before).every(c => c.kind === 'help'), 'your turn is not taken while helping');
  check((await page.evaluate(() => window.__spoken)).includes('A ladle?'), 'partner says "A ladle?" out loud');
  check(await page.isVisible('#helpedBox'), 'looked-up word shown as a chip');
  await page.evaluate(() => __say('yes a ladle we use a ladle', true));
  await page.waitForFunction(n => document.querySelectorAll('.msg.ai').length >= n, 3, { timeout: 6000 });
  const chatAfterHelp = calls.filter(c => c.kind === 'chat').pop();
  check(chatAfterHelp.last.includes('helped me with the word: ladle'), 'partner is told which word it helped with');
  await page.waitForFunction(() => document.body.dataset.state === 'listening');

  // 3. If the AI judges you unfinished it says "…" and keeps listening.
  const nAi = await page.evaluate(() => document.querySelectorAll('.msg.ai').length);
  await page.evaluate(() => __say('I like it', true));
  await wait(150);
  await page.evaluate(() => __say('because', true));
  await page.waitForFunction(n => window.__talkmate.S.turn.waited, null, { timeout: 6000 });
  check(await state() === 'listening' && await page.evaluate(n => document.querySelectorAll('.msg.ai').length === n, nAi), '"…" signal keeps listening without speaking');
  await page.evaluate(() => __say('it is fresh', true));
  await page.waitForFunction(n => document.querySelectorAll('.msg.ai').length > n, nAi, { timeout: 8000 });
  check(calls.filter(c => c.kind === 'chat').pop().last.includes('because'), 'continued sentence is sent as one turn');
  await page.waitForFunction(() => document.body.dataset.state === 'listening');

  // 4. Typed fallback
  await page.fill('#typeInput', 'I cook on weekends.');
  await page.press('#typeInput', 'Enter');
  await page.waitForFunction(() => document.body.dataset.state === 'listening' && window.__talkmate.S.log.filter(m => m.role === 'user').length === 4, null, { timeout: 5000 });
  check(true, 'typed message works');
  await page.screenshot({ path: process.env.SHOT_DIR ? process.env.SHOT_DIR + '/talk.png' : '/dev/null' });

  // 5. Feedback
  await page.click('#endBtn');
  await page.waitForSelector('.sent', { timeout: 5000 });
  const tags = await page.$$eval('.sent .tag', n => n.map(x => x.textContent));
  check(tags.join('|') === 'Correct|Correct, but…|Fix', 'feedback shows correct / polish / fix');
  check((await page.textContent('#fbWords')).includes('ladle'), 'looked-up words appear in feedback');
  const fbCall = calls.find(c => c.kind === 'feedback');
  check(fbCall && fbCall.last.includes('LEARNER: I went to the market and bought vegetables'), 'transcript sent for review');
  await page.screenshot({ path: process.env.SHOT_DIR ? process.env.SHOT_DIR + '/feedback.png' : '/dev/null', fullPage: true });
  await page.click('#historyBtn');
  check((await page.textContent('#memory')).includes('intermediate'), 'progress view remembers level');
  await page.screenshot({ path: process.env.SHOT_DIR ? process.env.SHOT_DIR + '/progress.png' : '/dev/null', fullPage: true });
  check(errors.length === 0, 'no page errors ' + errors.join('; '));
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
