# Talkmate – spoken English practice

Talk out loud with an AI conversation partner that behaves like a person:

- **Doesn't cut you off.** It waits while you pause to think. It waits longer if you stop on words like "and", "because" or "the", or while you're still making sounds like "ummm". If it starts to reply and you carry on talking, it drops its reply and keeps listening.
- **Helps instantly when you're stuck for a word.** Say "how do I say…", "what do you call it…", "what's the word for…" (or say the word in your own language), and it jumps in straight away with something like *"A ladle?"*, then lets you continue.
- **Talks like a friend, not an assistant.** Short replies, real reactions, one follow-up question, no lectures. It doesn't correct you mid-chat; it just uses the right form naturally in its reply.
- **Gives feedback at the end.** Each sentence is marked **Correct**, **Correct, but…** (with a more natural or polished way to say it) or **Fix** (with the correction and why). You also get scores, words to learn, speaking speed and filler count.
- **Remembers you.** Your level, interests, repeated mistakes and new words carry into the next conversation.

Situations: free chat, tell me about your day, job interview, new colleague small talk, café order, client call, share your opinion.

## What you need

- **Any modern browser.** In Chrome and Edge the browser writes down your speech live, for free. On iPhone, iPad, Safari and Firefox the app records short clips at your pauses and Gemini writes them down; it also spots when you're stuck for a word.
- **A free Gemini API key.** Go to <https://aistudio.google.com/apikey>, sign in with a Google account, click **Create API key** and paste it into the app. It's stored only in your browser.

## Running it

The page needs to be served over `http://localhost` or `https://` (browsers block the microphone on plain files). Pick one:

1. **On your computer** (Python is usually already installed):
   ```
   cd English
   python3 -m http.server 8000
   ```
   Then open <http://localhost:8000> in Chrome.
2. **As a website:** turn on GitHub Pages for this repository (Settings → Pages → deploy from this branch), or drag the folder onto <https://app.netlify.com/drop>.

## Privacy and security

- **No server, no accounts, no tracking.** The app is plain files. It has no analytics, ads, cookies or third-party scripts, and doesn't even load web fonts. A strict Content-Security-Policy stops the page from talking to anything except the AI service you choose.
- **Your API key** is sent only to that AI service, in a request header (never in a link). By default it's kept for the current tab only and forgotten when you close it. Tick "Remember my key on this device" only on your own computer. Settings → "Remove my key from this browser" deletes it.
- **Your transcripts, feedback and progress** stay in your browser's storage. Settings → "Delete all my data" wipes everything.
- **What does leave your device:** your voice goes to the browser's speech recognition (Google in Chrome, Microsoft in Edge), and the conversation text goes to the AI service. On Google's **free** Gemini tier, Google may use that text to improve its products, so never say passwords, bank or ID numbers, or other sensitive details in a conversation. A paid Gemini key isn't used that way.
- **Your key's own limits:** in Google AI Studio you can delete the key at any time and create a new one.

## Tips

- **Headphones** work best. In Settings, tick "I'm using headphones" so you can interrupt your partner just by speaking. Without headphones, the mic is paused while your partner talks so it doesn't hear itself; press **Interrupt** or the space bar to cut in.
- Change **"Patience before replying"** in Settings if your partner jumps in too early or waits too long.
- Set **your accent** in Settings (India, US, UK…) for more accurate recognition.
- Groq (free key at console.groq.com) is available as an alternative AI service.

## Project layout

| File | What it does |
|---|---|
| `index.html`, `styles.css` | The page |
| `js/app.js` | Conversation flow: turn-taking, word help, feedback, progress |
| `js/logic.js` | Turn-taking and word-help detection rules (unit-tested) |
| `js/prompts.js` | Everything the AI is told: personality, situations, feedback rubric |
| `js/speech.js` | Microphone, speech recognition and the speaking voice |
| `js/llm.js` | Calls to Gemini or Groq |

Tests: `node tests/logic.test.js`. For the browser test, run `node tests/e2e.js` (needs Playwright); it simulates a full conversation with a fake mic and a fake AI.

## Limits of this prototype

- The voice is the browser's built-in voice. Edge's "Natural" voices sound the most human; choose one in Settings. A premium voice service (such as ElevenLabs) would sound better, but it costs money.
- Chrome's speech recognition sends audio to Google to turn it into text, and it doesn't write down fillers like "um". The app listens to how loud the mic is so it still waits while you're making those sounds.
- Free Gemini keys have per-minute and per-day limits. The app uses the "lite" model, which has the largest free allowance. On iPhone each pause uses one extra request, so a long session uses more of the daily allowance. Settings → **Test connection** checks your key and models.
