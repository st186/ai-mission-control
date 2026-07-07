# Chrome Web Store listing — copy-paste material

## Name
AI Mission Control — notifications & token saver

## Summary (max 132 chars)
Get pinged when ChatGPT/Claude/Gemini finish, watch your context fill up, and cut token waste on PDFs, images & pastes.

## Description
Stop alt-tabbing to check if the AI is done. Stop hitting context limits by surprise.

AI Mission Control is a lightweight companion for people who work with AI all day — across ChatGPT, Claude, Gemini, Perplexity, and Google AI Studio.

⏰ KNOW WHEN IT'S DONE
• Desktop notification the moment a response finishes in a background tab
• Toolbar badge shows how many sessions are running right now
• One popup lists every AI tab with live status — click to jump to it

⛽ SEE YOUR CONTEXT FILLING UP
• In-page meter shows estimated context usage per conversation
• Warning when a chat gets heavy, with a one-click "distill" prompt to carry your work into a fresh chat

💸 STOP WASTING TOKENS
• Attach a PDF? Get offered a local conversion to Markdown — typically 50–70% fewer tokens for the same content
• CSV/JSON files become clean tables or schema + sample
• Large screenshots: see their real token cost, get a right-sized copy
• Re-pasting edited code? Paste just the diff instead
• Right-click any page → "Copy page as clean Markdown" (no nav, no ads, no cookie banners)

🔒 PRIVATE BY DESIGN
Everything runs locally in your browser. No account, no server, no analytics. Your files and conversations never leave your machine. (See privacy policy.)

Free while in beta. Feedback: subham.tiwari186@gmail.com

## Category
Productivity → Tools

## Language
English

## Permission justifications (paste into the review form)

- **notifications**: Shows a desktop notification when an AI response finishes
  generating in a background tab — the extension's core feature.
- **tabs**: Reads tab titles of supported AI sites to label sessions in the
  popup, and focuses the correct tab when the user clicks a notification or a
  session row.
- **storage**: Stores user preferences (sync) and temporary per-tab session
  state (session storage). No user content is persisted.
- **contextMenus**: Adds the "Copy page as clean Markdown" right-click action.
- **scripting + activeTab**: Injects the Markdown extractor into the current
  page only when the user explicitly invokes the context-menu action. No broad
  host access is requested for this feature.
- **Content scripts on 6 AI hosts**: Required to detect response-generation
  state, estimate context usage, and offer token-saving suggestions on those
  sites only. The extension does not run on any other site.
- **Remote code**: None. pdf.js is bundled in the package (vendor/).

## Data disclosure form answers
- Collects user data: **No** (all processing is local; nothing transmitted)
- Sells data: No. Uses for unrelated purposes: No. Creditworthiness: No.

## Assets still needed (before submitting)
- 1–5 screenshots, 1280×800 PNG (popup with sessions, meter on claude.ai,
  PDF toast, converter page, context-menu action)
- Optional: small promo tile 440×280
- Privacy policy URL (host PRIVACY.md — GitHub repo/pages works)
