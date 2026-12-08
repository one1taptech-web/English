/* Pure helpers: turn-taking heuristics, word-help detection, text utilities.
   No DOM access, so they can be unit-tested with Node (see tests/logic.test.js). */
(function (root) {
  'use strict';

  // Words that almost never end a finished thought. If the speaker stops on one
  // of these, they are probably thinking, not done, so we wait longer.
  const DANGLING = new Set(('and but or so because cause then the a an to of in on at for with from into ' +
    'about as than like my your his her their our its this that these those is are was were am be been being ' +
    'i we you they he she it which who whom whose when where if um umm uh uhh er erm hmm ah very really just ' +
    'quite more most much some any no not dont don\'t can could would should will shall might must have has had ' +
    'do does did going gonna wanna want wanted think thought by up down over under also even still only')
    .split(/\s+/));

  // Phrases a learner uses when they are stuck for a word.
  const HELP_RE = new RegExp('\\b(' + [
    'how (?:do|would|can|should|could) (?:i|you|we|one) say',
    'how to say',
    'what (?:do|would|did|does) (?:we|you|they|i|people|one) call',
    'what(?:\'?s| is| was) (?:the|that|this) (?:word|term)',
    'what(?:\'?s| is| was) (?:it|that|this|he|she) called',
    'what (?:are|were) (?:they|those|these) called',
    'what(?:\'?s| is) the (?:english|right|correct|proper|exact) (?:word|term)',
    'i (?:forgot|forget|can\'?t remember|cannot remember|don\'?t know|do not know) the (?:word|term|name)',
    'what(?:\'?s| is) the word for',
    'what do you call (?:it|that|this|them)',
    'in english (?:we|you) say',
    'what(?:\'?s| is) (?:it|that) in english'
  ].join('|') + ')\\b', 'gi');

  function lastHelpTrigger(text) {
    let m, last = null;
    HELP_RE.lastIndex = 0;
    while ((m = HELP_RE.exec(text))) last = { index: m.index, phrase: m[0], end: m.index + m[0].length };
    return last;
  }

  function words(text) {
    return (text || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  }

  function countWords(text) { return words(text).length; }

  function lastWord(text) { const w = words(text); return w[w.length - 1] || ''; }

  // Does this transcript look like the speaker paused mid-thought?
  function looksUnfinished(text) {
    const t = (text || '').trim();
    if (!t) return false;
    if (/[,;:\-–—]$/.test(t)) return true;
    const h = lastHelpTrigger(t);
    if (h && t.length - h.end < 30) return true; // just asked for a word: give them room
    return DANGLING.has(lastWord(t));
  }

  // How long (ms) to wait in silence before taking the turn.
  function endOfTurnDelay(text, patienceSec) {
    const base = Math.max(0.6, patienceSec || 1.4) * 1000;
    if (!text || !text.trim()) return base;
    if (looksUnfinished(text)) return base * 2.3;
    if (countWords(text) <= 2) return base * 1.1; // "yeah", "I think" – slight extra grace
    return base;
  }

  // Split streamed text into speakable sentences. Returns complete sentences and the leftover.
  function takeSentences(buffer) {
    const out = [];
    let rest = buffer;
    const re = /[.!?…]+["'”’)\]]*\s+/g;
    let m, cut = 0;
    while ((m = re.exec(buffer))) {
      const s = buffer.slice(cut, m.index + m[0].length).trim();
      if (s) out.push(s);
      cut = m.index + m[0].length;
    }
    rest = buffer.slice(cut);
    return { sentences: out, rest };
  }

  const FILLER_RE = /\b(um+|uh+|erm+|er|hmm+|you know|i mean|kind of|sort of)\b/gi;
  function countFillers(text) { return ((text || '').match(FILLER_RE) || []).length; }

  // Extract a JSON object from a model reply (handles ``` fences and chatter).
  function parseJSON(text) {
    if (!text) return null;
    let t = text.replace(/```(?:json)?/gi, '').trim();
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
  }

  // Is a model reply the "let them keep talking" signal?
  function isWaitSignal(text) {
    const t = (text || '').trim();
    return t === '' ? false : /^(…|\.\.\.|<wait>|\[wait\])$/i.test(t);
  }

  const api = { looksUnfinished, endOfTurnDelay, lastHelpTrigger, takeSentences, countWords,
    countFillers, parseJSON, isWaitSignal, lastWord };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TalkLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
