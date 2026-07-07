# AI Mission Control

A Chrome extension for people who work with AI all day. It watches your AI tabs
(ChatGPT, Claude, Gemini, Perplexity, Google AI Studio), shows every session's
status in one popup, and fires a desktop notification the moment a generation
finishes in a background tab — so you can stop alt-tabbing to check.

## Install (developer mode)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.

## Test it

1. Open [claude.ai](https://claude.ai) or [chatgpt.com](https://chatgpt.com).
2. Ask something that takes a while (e.g. "write a 1000-word story").
3. Switch to another tab or window while it generates.
4. You should get a desktop notification when it finishes; clicking it jumps
   back to that tab.
5. The toolbar badge shows how many sessions are currently running, and the
   popup lists every AI tab with live status.

By default you're only notified when the finishing tab is **not** focused
(no point pinging you about something you're watching). Tick *"Notify even
when the tab is focused"* in the popup to change that.

> Windows note: Chrome notifications arrive through the Windows notification
> center. If nothing appears, check that Focus Assist / Do Not Disturb is off
> and Chrome is allowed to send notifications in Windows Settings.

## How it works

- `src/content.js` runs on each supported AI site and polls (500ms) for the
  provider's "stop generating" button — visible while the model is streaming.
  Each provider has specific selectors plus a generic `aria-label*="stop"`
  fallback so a UI redesign degrades gracefully instead of breaking outright.
- `src/background.js` (MV3 service worker) tracks per-tab state in
  `chrome.storage.session` (survives worker restarts), updates the badge, and
  raises notifications on running → done transitions longer than 2 seconds.
- `src/popup/` renders the live session list; clicking a row focuses that tab.

## Token-saving features (v0.3.0)

- **Context meter** — in-page pill on AI sites + per-tab bars in the popup
  (estimated at ~4 chars/token from visible conversation text).
- **Compaction nudge** — at ~60% context usage, a toast (and a popup button)
  offers a "distill this conversation" prompt: the AI summarizes the chat into
  a brief you paste into a fresh conversation.
- **File interception** — attaching a PDF/CSV/JSON to an AI chat offers local
  conversion to Markdown (`src/converter/`, pdf.js bundled; CSV becomes a
  table or schema+sample for big files; JSON becomes schema + sample).
- **Image coaching** — attaching/pasting a large image shows its estimated
  token cost, suggests pasting text instead for screenshots of errors, and can
  put a downscaled copy (≤1568px — all the model actually sees) on your
  clipboard.
- **Paste-a-diff** — re-pasting an edited version of a recent large paste
  offers a line diff instead (the model already has the original in context).
- **Copy page as clean Markdown** — right-click any page (or selection) →
  strips nav/ads/boilerplate and copies markdown, with token savings shown.
  Uses `activeTab` so no broad host permissions are requested.

## Roadmap

- [ ] Real quota/rate-limit tracking (usage caps, resets)
- [ ] "Needs your input" detection (agent waiting on a permission prompt)
- [ ] Queue a follow-up prompt for when a session finishes
- [ ] OCR for scanned PDFs; XLSX support
- [ ] Accurate tokenizer (tiktoken-wasm) instead of chars/4
- [ ] More providers: Claude Code web, Codex, Mistral, DeepSeek
- [ ] Premium tier via ExtensionPay (see MONETIZATION.md)
