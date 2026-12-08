// Run: node tests/logic.test.js
const assert = require('assert');
const L = require('../js/logic.js');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('unfinished thoughts wait longer', () => {
  assert(L.looksUnfinished('I went to the market and'));
  assert(L.looksUnfinished('yesterday I was very'));
  assert(L.looksUnfinished('so basically um'));
  assert(L.looksUnfinished('my favourite food is,'));
  assert(!L.looksUnfinished('I went to the market yesterday'));
  assert(!L.looksUnfinished('I love cricket'));
  assert(L.endOfTurnDelay('I went to the', 1.4) > L.endOfTurnDelay('I went home', 1.4));
});

t('word-help phrases are detected', () => {
  for (const s of ['how do I say it', 'what do you call the thing you stir soup with',
    "what's the word for when you delay work", 'I forgot the word', 'what is it called',
    'how do you say jugaad in English', 'what is the English word for that', "what's it called"]) {
    assert(L.lastHelpTrigger(s), s);
  }
  for (const s of ['I called my mother', 'say hello to him', 'what do you think', 'the word count is high']) {
    assert(!L.lastHelpTrigger(s), s);
  }
  assert(L.looksUnfinished('we use the thing what do you call it'));
});

t('streamed text splits into sentences', () => {
  const r = L.takeSentences('Oh nice! What did you get? I love mark');
  assert.deepStrictEqual(r.sentences, ['Oh nice!', 'What did you get?']);
  assert.strictEqual(r.rest, 'I love mark');
  assert.deepStrictEqual(L.takeSentences('Version 3.5 is out').sentences, []);
});

t('JSON is extracted from chatty replies', () => {
  assert.deepStrictEqual(L.parseJSON('```json\n{"say":"A ladle?"}\n```'), { say: 'A ladle?' });
  assert.strictEqual(L.parseJSON('no json'), null);
});

t('wait signal and fillers', () => {
  assert(L.isWaitSignal('…')); assert(L.isWaitSignal(' ... ')); assert(!L.isWaitSignal('Oh...really?'));
  assert.strictEqual(L.countFillers('um I mean it was uh good you know'), 4);
});
console.log(n + ' tests passed');
