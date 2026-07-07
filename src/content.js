// AI Mission Control — content script.
//
// Runs on supported AI chat sites and provides:
//  1. Generation-state detection → notifications via background worker.
//  2. Context-usage estimation → in-page meter pill + popup stats.
//  3. Compaction nudge when the context window is filling up.
//  4. Attachment interception: PDFs/CSV/JSON → converter; big images →
//     "paste text instead" toast + downscaled copy to clipboard.
//  5. Paste-a-diff: re-pasting an edited version of a previous large paste
//     offers a line diff instead.
//
// Token counts are estimates (~4 chars/token). Selectors are defensive:
// provider-specific first, generic aria-label fallback second.

(() => {
  const PROVIDERS = [
    {
      hosts: ["chatgpt.com", "chat.openai.com"],
      name: "ChatGPT",
      contextLimit: 128000,
      selectors: [
        'button[data-testid="stop-button"]',
        'button[aria-label="Stop streaming"]',
        'button[aria-label="Stop generating"]'
      ],
      inputSelectors: ["#prompt-textarea", 'div[contenteditable="true"]'],
      sendSelectors: ['[data-testid="send-button"]', "#composer-submit-button"]
    },
    {
      hosts: ["claude.ai"],
      name: "Claude",
      contextLimit: 200000,
      selectors: [
        'button[aria-label="Stop response"]',
        'button[aria-label="Stop Response"]'
      ],
      inputSelectors: [
        'div[contenteditable="true"].ProseMirror',
        'div[contenteditable="true"]'
      ],
      sendSelectors: ['button[aria-label="Send message"]', 'button[aria-label*="Send" i]']
    },
    {
      hosts: ["gemini.google.com"],
      name: "Gemini",
      contextLimit: 1000000,
      selectors: [
        'button[aria-label="Stop response"]',
        ".stop-icon",
        "blinking-cursor"
      ],
      inputSelectors: [".ql-editor", 'div[contenteditable="true"]']
    },
    {
      hosts: ["www.perplexity.ai", "perplexity.ai"],
      name: "Perplexity",
      contextLimit: 127000,
      selectors: ['button[aria-label="Stop generating response"]'],
      inputSelectors: ["textarea", 'div[contenteditable="true"]']
    },
    {
      hosts: ["aistudio.google.com"],
      name: "AI Studio",
      contextLimit: 1000000,
      selectors: ["button.stop-button", 'button[aria-label="Stop generating"]'],
      inputSelectors: ["textarea", 'div[contenteditable="true"]']
    }
  ];

  const GENERIC_STOP = 'button[aria-label*="stop" i], button[title*="stop" i]';
  const CHARS_PER_TOKEN = 4;
  const POLL_MS = 500;
  const TOKEN_EVERY_TICKS = 6; // recompute tokens every 3s
  // storage.session quota is 10MB and base64 inflates ~4/3 — stay under it.
  const MAX_INLINE_FILE_BYTES = 6 * 1024 * 1024;
  const COMPACTION_PCT = 60;
  const IMAGE_MAX_USEFUL_DIM = 1568; // providers downscale past this anyway
  const DIFF_MIN_LINES = 40;
  const DIFF_MAX_LINES = 1500;

  const DISTILL_PROMPT = `Summarize this entire conversation into a compact brief I can paste into a fresh chat to continue seamlessly. Include: (1) the goal, (2) key decisions and why, (3) current state of the work with any essential code/config verbatim, (4) open questions / next steps. Be dense but complete. Output only the brief, nothing else.`;

  const provider = PROVIDERS.find((p) =>
    p.hosts.some((h) => location.hostname === h)
  );
  if (!provider) return;

  // Catch-all for the one error class we can't always pre-empt: after the
  // extension is reloaded, this orphaned script's chrome.* calls reject with
  // "Extension context invalidated". This listener lives in the extension's
  // isolated world, so it only sees OUR promises — page errors pass through.
  window.addEventListener("unhandledrejection", (e) => {
    const msg = String(e.reason?.message ?? e.reason ?? "");
    if (msg.includes("Extension context invalidated")) {
      e.preventDefault();
      die();
    }
  });

  let lastRunning = null;
  let lastTokens = 0;
  let tick = 0;
  let dead = false;
  let compactionNudged = false;
  let lastLargePaste = null; // { lines, at }

  // ---------- helpers ----------

  // When the extension is reloaded/updated, this orphaned script's bridge to
  // Chrome dies and chrome.runtime.id becomes undefined. Every chrome.* call
  // after that throws "Extension context invalidated" — so check first, and
  // tear everything down once it happens.
  function contextAlive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  function die() {
    if (dead) return;
    dead = true;
    clearInterval(timer);
    meter?.remove();
    meter = null;
    removeToast();
  }

  // All chrome messaging goes through this: never throws, never leaves an
  // unhandled rejection, self-destructs on a dead context.
  function safeSendMessage(msg) {
    if (dead || !contextAlive()) {
      die();
      return Promise.resolve(null);
    }
    try {
      return Promise.resolve(chrome.runtime.sendMessage(msg)).catch(() => null);
    } catch {
      die();
      return Promise.resolve(null);
    }
  }

  function isVisible(el) {
    return !!el && el.offsetParent !== null;
  }

  function fmtTokens(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function meterColor(pct) {
    if (pct >= 85) return "#e5484d";
    if (pct >= 60) return "#e8833a";
    return "#4cc38a";
  }

  // ---------- generic toast ----------

  let toast = null;

  function removeToast() {
    toast?.remove();
    toast = null;
  }

  // bodyEl: prebuilt DOM node; buttons: [{label, primary, onClick}]
  function showToast(bodyEl, buttons, ttlMs = 30000) {
    removeToast();
    toast = document.createElement("div");
    toast.style.cssText = [
      "position:fixed", "bottom:60px", "left:50%", "transform:translateX(-50%)",
      "z-index:2147483647", "background:#16161d", "color:#e8e8ee",
      "border:1px solid #34343f", "border-radius:12px", "padding:14px 16px",
      "font:13px/1.5 system-ui,sans-serif", "max-width:440px",
      "box-shadow:0 6px 24px #000a"
    ].join(";");

    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;margin-top:10px;flex-wrap:wrap";
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.textContent = b.label;
      btn.style.cssText = b.primary
        ? "background:#e8833a;color:#16161d;border:0;border-radius:8px;padding:7px 12px;font-weight:600;cursor:pointer;font:inherit"
        : "background:#2a2a36;color:#e8e8ee;border:0;border-radius:8px;padding:7px 12px;cursor:pointer;font:inherit";
      btn.addEventListener("click", () => b.onClick(btn));
      row.appendChild(btn);
    }

    toast.append(bodyEl, row);
    document.documentElement.appendChild(toast);
    setTimeout(() => {
      if (toast) removeToast();
    }, ttlMs);
  }

  function toastBody(html) {
    const div = document.createElement("div");
    div.innerHTML = html;
    return div;
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- generation state ----------

  function isRunning() {
    for (const sel of provider.selectors) {
      try {
        if (isVisible(document.querySelector(sel))) return true;
      } catch {
        /* bad selector — ignore */
      }
    }
    for (const el of document.querySelectorAll(GENERIC_STOP)) {
      if (isVisible(el)) return true;
    }
    return false;
  }

  function estimateTokens() {
    const root = document.querySelector("main") || document.body;
    if (!root) return 0;
    return Math.round(root.innerText.length / CHARS_PER_TOKEN);
  }

  function report(running, tokens) {
    safeSendMessage({
      type: "ai-state",
      provider: provider.name,
      running,
      tokens,
      contextLimit: provider.contextLimit,
      title: document.title
    });
  }

  // ---------- in-page usage meter ----------

  let meter = null;
  let meterEnabled = true;

  function ensureMeter() {
    if (meter || !meterEnabled) return;
    meter = document.createElement("div");
    meter.id = "aimc-meter";
    meter.style.cssText = [
      "position:fixed", "bottom:14px", "right:14px", "z-index:2147483646",
      "background:#16161dee", "color:#e8e8ee", "border:1px solid #34343f",
      "border-radius:999px", "padding:6px 12px",
      "font:12px/1.2 system-ui,sans-serif",
      "display:flex", "align-items:center", "gap:8px",
      "cursor:pointer", "user-select:none",
      "box-shadow:0 2px 10px #0006"
    ].join(";");
    meter.title =
      "Estimated context usage (AI Mission Control) — click to hide, re-enable from the popup";
    meter.addEventListener("click", () => {
      try {
        chrome.storage.sync.set({ showMeter: false });
      } catch {
        die(); // context gone — just remove the UI locally
      }
    });

    const bar = document.createElement("span");
    bar.style.cssText =
      "width:56px;height:6px;border-radius:3px;background:#34343f;overflow:hidden;display:inline-block";
    const fill = document.createElement("span");
    fill.id = "aimc-meter-fill";
    fill.style.cssText =
      "display:block;height:100%;width:0%;background:#4cc38a;border-radius:3px;transition:width .4s";
    bar.appendChild(fill);

    const label = document.createElement("span");
    label.id = "aimc-meter-label";

    meter.append(bar, label);
    document.documentElement.appendChild(meter);
  }

  function updateMeter(tokens) {
    if (!meterEnabled) return;
    ensureMeter();
    if (!meter) return;
    const pct = Math.min(100, (tokens / provider.contextLimit) * 100);
    meter.querySelector("#aimc-meter-fill").style.width = pct.toFixed(1) + "%";
    meter.querySelector("#aimc-meter-fill").style.background = meterColor(pct);
    meter.querySelector("#aimc-meter-label").textContent =
      `~${fmtTokens(tokens)} / ${fmtTokens(provider.contextLimit)} (${pct < 1 ? "<1" : Math.round(pct)}%)`;
  }

  chrome.storage.sync
    .get({ showMeter: true })
    .then(({ showMeter }) => {
      meterEnabled = showMeter;
      if (meterEnabled) updateMeter(estimateTokens());
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.showMeter) {
      meterEnabled = changes.showMeter.newValue;
      if (!meterEnabled) {
        meter?.remove();
        meter = null;
      } else {
        updateMeter(lastTokens);
      }
    }
  });

  // ---------- compaction nudge ----------

  function maybeNudgeCompaction(tokens) {
    if (compactionNudged) return;
    const pct = (tokens / provider.contextLimit) * 100;
    if (pct < COMPACTION_PCT) return;
    compactionNudged = true;
    showToast(
      toastBody(
        `<b>⛽ Context is ~${Math.round(pct)}% full.</b><br>` +
          `Long conversations slow down, cost more per message, and degrade in quality. ` +
          `Distill this chat into a brief and continue in a fresh one?`
      ),
      [
        {
          label: "Copy distill prompt",
          primary: true,
          onClick: async (btn) => {
            const ok = await copyText(DISTILL_PROMPT);
            btn.textContent = ok ? "Copied ✓ — paste it in the chat" : "Copy failed";
            setTimeout(removeToast, 2500);
          }
        },
        { label: "Not now", onClick: removeToast }
      ],
      45000
    );
  }

  // ---------- attachment interception (PDF / CSV / JSON / images) ----------

  const CONVERTIBLE = [
    { test: (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name), kind: "PDF", note: "PDF uploads typically burn <b>2–3× more tokens</b> than Markdown." },
    { test: (f) => f.type === "text/csv" || /\.csv$/i.test(f.name), kind: "CSV", note: "Raw CSV tokenizes poorly — a Markdown table or schema + sample rows is <b>far cheaper</b> and usually all the model needs." },
    { test: (f) => f.type === "application/json" || /\.json$/i.test(f.name), kind: "JSON", note: "Raw JSON is token-heavy (punctuation + repeated keys). A schema + representative sample is <b>much cheaper</b>." }
  ];

  // Best-effort removal of attachment chips near the composer. Walks outward
  // from the composer one ancestor at a time and clicks matching buttons at
  // the FIRST level that has any — closest scope wins, so we never reach
  // page-level delete buttons. (Claude's chips are not inside a <form>,
  // which is why a form-only scope missed them.)
  function removeAttachments() {
    const composer = findComposer();
    if (!composer) return 0;

    const labelOf = (b) =>
      (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("title") || "");
    const broad = /remove|delete|discard/i;
    // Attachment-specific: safe to click even when the button is hidden
    // (hover-revealed chips are often display:none until mouseover).
    const strict = /remove\s+(attachment|file|image|document|pdf)|remove\s+from\s+(chat|message)/i;

    let el = composer.parentElement;
    for (let depth = 0; depth < 10 && el; depth++, el = el.parentElement) {
      const all = [
        ...el.querySelectorAll(
          'button[aria-label], button[title], [role="button"][aria-label]'
        )
      ];
      const visible = all.filter((b) => broad.test(labelOf(b)) && isVisible(b));
      if (visible.length) {
        visible.forEach((b) => b.click());
        return visible.length;
      }
      const hidden = all.filter((b) => strict.test(labelOf(b)));
      if (hidden.length) {
        hidden.forEach((b) => b.click());
        return hidden.length;
      }
    }
    return 0;
  }

  // Upload-progress heuristic. Primary signal: providers disable the send
  // button while an attachment is uploading and enable it when it's ready.
  // Secondary: spinners/progressbars near the composer.
  function findSendButton() {
    const sels = [
      ...(provider.sendSelectors || []),
      'button[aria-label*="send" i]',
      'form button[type="submit"]'
    ];
    for (const sel of sels) {
      try {
        const el = document.querySelector(sel);
        if (isVisible(el)) return el;
      } catch { /* bad selector — ignore */ }
    }
    return null;
  }

  function uploadInProgress() {
    const send = findSendButton();
    if (
      send &&
      (send.disabled || send.getAttribute("aria-disabled") === "true")
    ) {
      return true;
    }
    const composer = findComposer();
    const scope = composer?.closest("form") || composer?.parentElement?.parentElement || document.body;
    return !!scope.querySelector(
      '[role="progressbar"], progress, [aria-busy="true"], .animate-spin'
    );
  }

  // Wait until the attachment finishes uploading before showing the convert
  // toast (a few consecutive calm checks), so the offer arrives when the
  // user can actually act on it. Falls through after 90s regardless.
  function afterUpload(cb) {
    const start = Date.now();
    let calm = 0;
    const iv = setInterval(() => {
      if (dead || !contextAlive()) {
        clearInterval(iv);
        die();
        return;
      }
      if (Date.now() - start > 90000) {
        clearInterval(iv);
        cb();
        return;
      }
      if (uploadInProgress()) {
        calm = 0;
      } else if (++calm >= 3 && Date.now() - start >= 1200) {
        clearInterval(iv);
        cb();
      }
    }, 400);
  }

  function showConvertToast(file, kind, note) {
    showToast(
      toastBody(
        `<b>📄 ${escapeHtml(file.name)}</b> attached.<br>${note} Convert it locally?`
      ),
      [
        {
          label: `Convert to MD & remove the ${kind}`,
          primary: true,
          onClick: (btn) => {
            btn.disabled = true;
            const removed = removeAttachments();
            btn.textContent = removed
              ? `${kind} removed ✓ — opening converter…`
              : "Opening converter… (remove the attachment manually)";
            sendFileToConverter(file).finally(() => setTimeout(removeToast, 1500));
          }
        },
        {
          label: "Convert only",
          onClick: (btn) => {
            btn.textContent = "Opening converter…";
            btn.disabled = true;
            sendFileToConverter(file).finally(removeToast);
          }
        },
        { label: `Keep the ${kind}`, onClick: removeToast }
      ],
      120000 // big uploads take a while — don't vanish mid-upload
    );
  }

  async function sendFileToConverter(file) {
    let dataUrl = null;
    if (file.size <= MAX_INLINE_FILE_BYTES) {
      try {
        dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = reject;
          r.readAsDataURL(file);
        });
      } catch {
        dataUrl = null;
      }
    }
    await safeSendMessage({ type: "convert-file", name: file.name, dataUrl });
  }

  // Image handling: estimate cost, offer downscaled copy on the clipboard.
  async function showImageToast(file) {
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch {
      return;
    }
    const { width: w, height: h } = bmp;
    const scale = Math.min(1, IMAGE_MAX_USEFUL_DIM / Math.max(w, h));
    // ≈ Claude's billing: pixels / 750, after the provider's own downscale.
    const estTokens = Math.round((w * scale * h * scale) / 750);
    const oversized = scale < 1;

    // Small images are cheap — don't nag.
    if (estTokens < 400 && !oversized) { bmp.close(); return; }

    const parts = [
      `<b>🖼️ Image attached</b> (${w}×${h}, ~${fmtTokens(estTokens)} tokens).`,
      `If it's a screenshot of text or an error, <b>pasting the actual text is ~95% cheaper</b> and more accurate.`
    ];
    if (oversized) {
      parts.push(
        `It's also larger than the ~${IMAGE_MAX_USEFUL_DIM}px the model actually sees — a downscaled copy loses nothing.`
      );
    }

    const buttons = [];
    if (oversized) {
      buttons.push({
        label: "Copy downscaled image",
        primary: true,
        onClick: async (btn) => {
          try {
            const canvas = document.createElement("canvas");
            canvas.width = Math.round(w * scale);
            canvas.height = Math.round(h * scale);
            canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
            await navigator.clipboard.write([
              new ClipboardItem({ "image/png": blob })
            ]);
            btn.textContent = "Copied ✓ — replace the attachment";
          } catch {
            btn.textContent = "Copy failed (site blocked clipboard)";
          }
          setTimeout(removeToast, 3000);
        }
      });
    }
    buttons.push({ label: "Keep as is", onClick: removeToast });

    showToast(toastBody(parts.join("<br>")), buttons);
    // Note: bitmap stays alive for the downscale button; GC reclaims it.
  }

  // ChatGPT fires the attach event twice for one file (and paste+change can
  // both fire) — treat the same name+size within 10s as one attachment.
  let lastFileKey = null;
  let lastFileAt = 0;

  function checkFiles(files) {
    if (dead) return;
    for (const f of files || []) {
      const key = `${f.name}:${f.size}`;
      const isDup = key === lastFileKey && Date.now() - lastFileAt < 10000;

      for (const c of CONVERTIBLE) {
        if (c.test(f)) {
          if (isDup) return;
          lastFileKey = key;
          lastFileAt = Date.now();
          afterUpload(() => showConvertToast(f, c.kind, c.note));
          return;
        }
      }
      if (f.type.startsWith("image/")) {
        if (isDup) return;
        lastFileKey = key;
        lastFileAt = Date.now();
        showImageToast(f);
        return;
      }
    }
  }

  document.addEventListener(
    "change",
    (e) => {
      if (e.target instanceof HTMLInputElement && e.target.type === "file") {
        checkFiles(e.target.files);
      }
    },
    true
  );
  document.addEventListener("drop", (e) => checkFiles(e.dataTransfer?.files), true);

  // ---------- paste handling: images + paste-a-diff ----------

  function buildDiff(oldLines, newLines) {
    // Trim common prefix/suffix, LCS the middle, emit hunks with 2 context lines.
    let start = 0;
    while (
      start < oldLines.length &&
      start < newLines.length &&
      oldLines[start] === newLines[start]
    ) start++;
    let endO = oldLines.length, endN = newLines.length;
    while (
      endO > start && endN > start &&
      oldLines[endO - 1] === newLines[endN - 1]
    ) { endO--; endN--; }

    const a = oldLines.slice(start, endO);
    const b = newLines.slice(start, endN);
    if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return null;

    // LCS table (Uint16 is fine: lengths capped above).
    const m = a.length, n = b.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * (n + 1) + j] =
          a[i] === b[j]
            ? dp[(i + 1) * (n + 1) + j + 1] + 1
            : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + j + 1]);
      }
    }
    const ops = []; // {t: ' '|'-'|'+', line}
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) { ops.push({ t: " ", line: a[i] }); i++; j++; }
      else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + j + 1]) {
        ops.push({ t: "-", line: a[i] }); i++;
      } else { ops.push({ t: "+", line: b[j] }); j++; }
    }
    while (i < m) ops.push({ t: "-", line: a[i++] });
    while (j < n) ops.push({ t: "+", line: b[j++] });

    // Group into hunks with 2 lines of context.
    const CTX = 2;
    const out = [];
    let hunk = null, gap = 0;
    ops.forEach((op, idx) => {
      if (op.t !== " ") {
        if (!hunk) {
          hunk = [];
          for (let k = Math.max(0, idx - CTX); k < idx; k++) {
            if (ops[k].t === " ") hunk.push("  " + ops[k].line);
          }
        }
        hunk.push((op.t === "-" ? "- " : "+ ") + op.line);
        gap = 0;
      } else if (hunk) {
        gap++;
        if (gap <= CTX) hunk.push("  " + op.line);
        if (gap > CTX) { out.push(hunk.join("\n")); hunk = null; }
      }
    });
    if (hunk) out.push(hunk.join("\n"));
    if (!out.length) return null;

    return (
      `[Diff against the version I pasted earlier — unchanged lines omitted. ` +
      `Lines starting with "-" were removed, "+" were added.]\n\n` +
      "```diff\n" + out.join("\n@@\n") + "\n```"
    );
  }

  function handleTextPaste(text) {
    if (dead) return;
    const lines = text.split("\n");
    if (lines.length < DIFF_MIN_LINES) return;

    const prev = lastLargePaste;
    lastLargePaste = { lines, at: Date.now() };
    if (!prev) return;

    // Similar enough to be an edited re-paste?
    const prevSet = new Set(prev.lines);
    let shared = 0;
    for (const l of lines) if (prevSet.has(l)) shared++;
    const similarity = shared / Math.max(lines.length, prev.lines.length);
    if (similarity < 0.6 || similarity > 0.999) return;

    const diff = buildDiff(prev.lines, lines);
    if (!diff) return;
    const fullTokens = Math.round(text.length / CHARS_PER_TOKEN);
    const diffTokens = Math.round(diff.length / CHARS_PER_TOKEN);
    if (diffTokens >= fullTokens * 0.7) return; // not worth the ceremony

    showToast(
      toastBody(
        `<b>♻️ This looks like an edited version of your last paste.</b><br>` +
          `Full paste ≈ ${fmtTokens(fullTokens)} tokens; the diff alone ≈ ${fmtTokens(diffTokens)} ` +
          `(<b>${Math.round((1 - diffTokens / fullTokens) * 100)}% smaller</b>). ` +
          `The model already has the previous version in context.`
      ),
      [
        {
          label: "Copy diff",
          primary: true,
          onClick: async (btn) => {
            const ok = await copyText(diff);
            btn.textContent = ok ? "Copied ✓ — replace your paste" : "Copy failed";
            setTimeout(removeToast, 3000);
          }
        },
        { label: "Keep full paste", onClick: removeToast }
      ]
    );
  }

  document.addEventListener(
    "paste",
    (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      if (dt.files?.length) {
        checkFiles(dt.files);
        return;
      }
      const text = dt.getData("text/plain");
      if (text) handleTextPaste(text);
    },
    true
  );

  // ---------- "replace your attachment" reminder ----------

  // The converter tab tells us (via background) when markdown is ready.
  // The user often forgets the original PDF is still attached — remind them
  // the moment they come back to this tab, and offer to insert the markdown
  // into the chat box directly.

  function findComposer() {
    for (const sel of provider.inputSelectors || []) {
      const el = document.querySelector(sel);
      if (isVisible(el)) return el;
    }
    return null;
  }

  function insertIntoComposer(text) {
    const el = findComposer();
    if (!el) return false;
    el.focus();
    try {
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        // Use the native setter so React/Vue state pick the change up.
        const proto = el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        // Contenteditable (ProseMirror/Quill) — insertText goes through
        // the editor's own input handling.
        document.execCommand("insertText", false, text);
      }
      return true;
    } catch {
      return false;
    }
  }

  function showMdReadyToast(name, md) {
    const buttons = [];
    if (md) {
      buttons.push({
        label: "Insert markdown into chat",
        primary: true,
        onClick: async (btn) => {
          if (btn.disabled) return;
          btn.disabled = true; // one-shot: a second click must not re-insert
          btn.style.opacity = "0.6";
          btn.style.cursor = "default";
          const removed = removeAttachments(); // clears leftover PDF chip too
          if (insertIntoComposer(md)) {
            btn.textContent = removed
              ? "Done ✓ (attachment removed, markdown inserted)"
              : "Markdown inserted ✓ — verify the attachment is gone";
            setTimeout(removeToast, 4000);
          } else {
            const ok = await copyText(md);
            btn.textContent = ok
              ? "Couldn't find the chat box — copied instead, press Ctrl+V"
              : "Failed — use Copy in the converter tab";
          }
        }
      });
    }
    buttons.push({ label: "Dismiss", onClick: removeToast });

    showToast(
      toastBody(
        `<b>✅ Markdown for ${escapeHtml(name)} is ready.</b><br>` +
          `<b>Remove the original attachment</b> from your message — it will ` +
          `still cost full tokens if you send it — and use the markdown instead.`
      ),
      buttons,
      90000
    );
  }

  let pendingMdReady = null;

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && pendingMdReady) {
      const { name, md } = pendingMdReady;
      pendingMdReady = null;
      showMdReadyToast(name, md);
    }
  });

  // ---------- popup / converter requests ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "get-distill-prompt") {
      sendResponse({ prompt: DISTILL_PROMPT });
    }
    if (msg.type === "md-ready") {
      safeSendMessage({ type: "md-ready-ack" });
      if (document.visibilityState === "visible") {
        showMdReadyToast(msg.name, msg.md);
      } else {
        pendingMdReady = { name: msg.name, md: msg.md };
      }
    }
  });

  // If this tab was discarded and reloaded while the converter was open
  // (Memory Saver does this to background tabs — it also wipes the page's
  // draft, attachment included), recover the reminder from the background.
  safeSendMessage({ type: "get-pending-md" }).then((resp) => {
    if (!resp?.name || dead) return;
    safeSendMessage({ type: "md-ready-ack" });
    if (document.visibilityState === "visible") {
      showMdReadyToast(resp.name, resp.md);
    } else {
      pendingMdReady = { name: resp.name, md: resp.md };
    }
  });

  // ---------- main loop ----------

  const timer = setInterval(() => {
    if (dead) return;
    if (!contextAlive()) return die(); // extension reloaded — shut down cleanly
    const running = isRunning();
    tick++;

    let tokensChanged = false;
    if (tick % TOKEN_EVERY_TICKS === 0) {
      const tokens = estimateTokens();
      if (Math.abs(tokens - lastTokens) > Math.max(200, lastTokens * 0.02)) {
        lastTokens = tokens;
        tokensChanged = true;
      }
      updateMeter(tokens);
      maybeNudgeCompaction(tokens);
    }

    if (running !== lastRunning || tokensChanged) {
      lastRunning = running;
      report(running, lastTokens);
    }
  }, POLL_MS);

  lastTokens = estimateTokens();
  lastRunning = isRunning();
  report(lastRunning, lastTokens);
})();
