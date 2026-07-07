// AI Mission Control — background service worker.
// Tracks per-tab AI session state, badge, and completion notifications;
// hands files off to the converter page; owns the "Copy page as clean
// Markdown" context menu (injected on demand via activeTab, so no broad
// host permissions are needed).

const MIN_RUN_MS = 2000; // ignore blips shorter than this — not worth a ping

// ---------- monetization (ExtPay) ----------
// Flip MONETIZATION_ENABLED to true AFTER registering the extension at
// https://extensionpay.com with the short id below and connecting Stripe.
// While false: no paywall, no ExtPay network calls; stats still accumulate
// so the "tokens saved" number is meaningful from day one.
const MONETIZATION_ENABLED = false;
const EXTPAY_ID = "ai-mission-control"; // must match extensionpay.com registration
const FREE_CONVERSIONS_PER_MONTH = 5;

let extpay = null;
if (MONETIZATION_ENABLED) {
  try {
    importScripts("../vendor/ExtPay.js");
    extpay = ExtPay(EXTPAY_ID);
    extpay.startBackground();
  } catch (e) {
    console.error("ExtPay init failed — paywall disabled:", e);
    extpay = null;
  }
}

async function isPro() {
  if (!extpay) return false;
  try {
    const user = await extpay.getUser();
    return !!user?.paid;
  } catch {
    // Network hiccup — fail open. Never lock a paying user out.
    return true;
  }
}

function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function getStats() {
  const { aimcStats } = await chrome.storage.sync.get("aimcStats");
  const month = currentMonthKey();
  if (!aimcStats || aimcStats.month !== month) {
    return { month, conversions: 0, tokensSavedMonth: 0, tokensSavedTotal: aimcStats?.tokensSavedTotal ?? 0 };
  }
  return aimcStats;
}

async function saveStats(stats) {
  await chrome.storage.sync.set({ aimcStats: stats }).catch(() => {});
}

// Serialize state read-modify-write cycles; messages can arrive concurrently.
let queue = Promise.resolve();
function withSessions(fn) {
  queue = queue
    .then(async () => {
      const { sessions = {} } = await chrome.storage.session.get("sessions");
      const result = await fn(sessions);
      await chrome.storage.session.set({ sessions });
      return result;
    })
    .catch((e) => console.error("AI Mission Control:", e));
  return queue;
}

async function updateBadge(sessions) {
  const running = Object.values(sessions).filter((s) => s.running).length;
  await chrome.action.setBadgeText({ text: running ? String(running) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#e8833a" });
}

async function tabIsFocused(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) return false;
    const win = await chrome.windows.get(tab.windowId);
    return win.focused;
  } catch {
    return false;
  }
}

async function notifyDone(tabId, session) {
  const { alwaysNotify = false } = await chrome.storage.sync.get("alwaysNotify");
  if (!alwaysNotify && (await tabIsFocused(tabId))) return;

  chrome.notifications.create(`done-${tabId}-${Date.now()}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: `${session.provider} finished`,
    message: session.title || "Your AI response is ready.",
    priority: 2
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ai-state" && sender.tab?.id != null) {
    const tabId = sender.tab.id;
    withSessions(async (sessions) => {
      const prev = sessions[tabId];
      const wasRunning = prev?.running === true;

      sessions[tabId] = {
        provider: msg.provider,
        title: msg.title || sender.tab.title || "",
        running: msg.running,
        tokens: msg.tokens ?? prev?.tokens ?? 0,
        contextLimit: msg.contextLimit ?? prev?.contextLimit ?? null,
        since: msg.running && !wasRunning ? Date.now() : prev?.since ?? null,
        finishedAt: prev?.finishedAt ?? null,
        windowId: sender.tab.windowId
      };

      if (wasRunning && !msg.running) {
        const ranFor = Date.now() - (prev.since ?? 0);
        sessions[tabId].since = null;
        sessions[tabId].finishedAt = Date.now();
        if (ranFor >= MIN_RUN_MS) await notifyDone(tabId, sessions[tabId]);
      }
      await updateBadge(sessions);
    });
    return;
  }

  if (msg.type === "convert-file") {
    (async () => {
      try {
        if (msg.dataUrl) {
          await chrome.storage.session.set({
            pendingFile: { name: msg.name, dataUrl: msg.dataUrl }
          });
        } else {
          await chrome.storage.session.remove("pendingFile");
        }
      } catch {
        // Quota exceeded etc. — converter falls back to its file picker.
        await chrome.storage.session.remove("pendingFile").catch(() => {});
      }
      // Remember which AI tab this came from so the converter can tell it
      // when the markdown is ready (→ "replace your attachment" reminder).
      if (sender.tab?.id != null) {
        await chrome.storage.session.set({ converterSource: sender.tab.id });
      }
      chrome.tabs.create({
        url: chrome.runtime.getURL("src/converter/converter.html")
      });
    })();
    return;
  }

  if (msg.type === "md-ready") {
    (async () => {
      const { converterSource } = await chrome.storage.session.get("converterSource");
      if (converterSource == null) return;
      // Persist first: the source tab may be discarded by Memory Saver while
      // the user is in the converter, and reload as a blank page. The fresh
      // content script asks for this on startup (get-pending-md).
      const { pendingMd = {} } = await chrome.storage.session.get("pendingMd");
      pendingMd[converterSource] = { name: msg.name, md: msg.md, at: Date.now() };
      await chrome.storage.session.set({ pendingMd }).catch(() => {});
      chrome.tabs
        .sendMessage(converterSource, {
          type: "md-ready",
          name: msg.name,
          md: msg.md
        })
        .catch(() => {}); // tab discarded/closed — startup path will cover it
    })();
    return;
  }

  // Fresh content script (after tab reload/discard) asking if markdown was
  // produced for it while it was gone.
  if (msg.type === "get-pending-md" && sender.tab?.id != null) {
    (async () => {
      const { pendingMd = {} } = await chrome.storage.session.get("pendingMd");
      const entry = pendingMd[sender.tab.id];
      const fresh = entry && Date.now() - entry.at < 15 * 60 * 1000;
      sendResponse(fresh ? { name: entry.name, md: entry.md } : null);
    })();
    return true; // async response
  }

  // Content script confirms the reminder was shown — stop persisting it.
  if (msg.type === "md-ready-ack" && sender.tab?.id != null) {
    (async () => {
      const { pendingMd = {} } = await chrome.storage.session.get("pendingMd");
      delete pendingMd[sender.tab.id];
      await chrome.storage.session.set({ pendingMd }).catch(() => {});
    })();
    return;
  }

  // ---------- licensing / stats ----------

  if (msg.type === "can-convert") {
    (async () => {
      const stats = await getStats();
      if (!MONETIZATION_ENABLED || (await isPro())) {
        sendResponse({ allowed: true, pro: true, remaining: null });
        return;
      }
      const remaining = FREE_CONVERSIONS_PER_MONTH - stats.conversions;
      sendResponse({ allowed: remaining > 0, pro: false, remaining: Math.max(0, remaining) });
    })();
    return true;
  }

  if (msg.type === "record-conversion") {
    (async () => {
      const stats = await getStats();
      stats.conversions += 1;
      stats.tokensSavedMonth = (stats.tokensSavedMonth ?? 0) + (msg.tokensSaved ?? 0);
      stats.tokensSavedTotal = (stats.tokensSavedTotal ?? 0) + (msg.tokensSaved ?? 0);
      await saveStats(stats);
    })();
    return;
  }

  if (msg.type === "get-license") {
    (async () => {
      const stats = await getStats();
      sendResponse({
        enabled: MONETIZATION_ENABLED,
        pro: await isPro(),
        conversions: stats.conversions,
        freeLimit: FREE_CONVERSIONS_PER_MONTH,
        tokensSavedMonth: stats.tokensSavedMonth ?? 0,
        tokensSavedTotal: stats.tokensSavedTotal ?? 0
      });
    })();
    return true;
  }

  if (msg.type === "open-payment") {
    if (extpay) extpay.openPaymentPage();
    return;
  }

  if (msg.type === "get-sessions") {
    withSessions(async (sessions) => sessions).then((sessions) =>
      sendResponse(sessions || {})
    );
    return true; // async response
  }

  if (msg.type === "focus-tab" && msg.tabId != null) {
    chrome.tabs.get(msg.tabId).then(async (tab) => {
      await chrome.tabs.update(msg.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    }).catch(() => {});
  }
});

// Clicking a notification jumps to the tab that finished.
chrome.notifications.onClicked.addListener(async (id) => {
  const match = id.match(/^done-(\d+)-/);
  if (!match) return;
  const tabId = Number(match[1]);
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    // Tab is gone — nothing to focus.
  }
  chrome.notifications.clear(id);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  withSessions(async (sessions) => {
    delete sessions[tabId];
    await updateBadge(sessions);
  });
  chrome.storage.session.get("pendingMd").then(({ pendingMd = {} }) => {
    if (tabId in pendingMd) {
      delete pendingMd[tabId];
      chrome.storage.session.set({ pendingMd }).catch(() => {});
    }
  }).catch(() => {});
});

// ---------- "Copy page as clean Markdown" context menu ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "aimc-copy-md",
    title: "Copy page as clean Markdown",
    contexts: ["page", "selection"]
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "aimc-copy-md" || !tab?.id) return;
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageAsMarkdown,
      args: [!!info.selectionText]
    });
    if (result?.ok) {
      chrome.notifications.create({
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: "Copied as Markdown",
        message: `~${result.tokens} tokens (raw page text would be ~${result.rawTokens}). Paste it into your AI chat.`
      });
    }
  } catch (e) {
    chrome.notifications.create({
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: "Couldn't copy this page",
      message: "This page blocks script injection (e.g. Chrome Web Store or browser pages)."
    });
  }
});

// Injected into the target page via chrome.scripting — must be fully
// self-contained (no closure over extension scope).
function extractPageAsMarkdown(useSelection) {
  const CHARS_PER_TOKEN = 4;

  function pickRoot() {
    if (useSelection) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) {
        const div = document.createElement("div");
        for (let i = 0; i < sel.rangeCount; i++) {
          div.appendChild(sel.getRangeAt(i).cloneContents());
        }
        return div;
      }
    }
    const candidates = [
      document.querySelector("article"),
      document.querySelector("main"),
      document.querySelector('[role="main"]'),
      document.body
    ].filter(Boolean);
    // First candidate with a meaningful amount of text wins.
    for (const c of candidates) {
      if (c.innerText && c.innerText.length > 200) return c.cloneNode(true);
    }
    return document.body.cloneNode(true);
  }

  const root = pickRoot();
  const rawLen = (document.body.innerText || "").length;

  // Strip chrome/boilerplate.
  root
    .querySelectorAll(
      "script,style,noscript,svg,iframe,canvas,nav,footer,header,aside," +
        'form,button,[role="navigation"],[role="banner"],[role="contentinfo"],' +
        '[aria-hidden="true"],.nav,.navbar,.footer,.sidebar,.cookie,.ad,.ads'
    )
    .forEach((el) => el.remove());

  function mdEscape(s) {
    return s.replace(/\s+/g, " ");
  }

  function walk(node, ctx) {
    if (node.nodeType === Node.TEXT_NODE) return mdEscape(node.textContent);
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    const kids = () => [...node.childNodes].map((n) => walk(n, ctx)).join("");

    switch (tag) {
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        return `\n\n${"#".repeat(+tag[1])} ${kids().trim()}\n\n`;
      case "p": case "div": case "section": case "article":
        return `\n\n${kids().trim()}\n\n`;
      case "br": return "\n";
      case "hr": return "\n\n---\n\n";
      case "li": return `\n${ctx.listPrefix || "-"} ${kids().trim()}`;
      case "ul": case "ol": {
        const prev = ctx.listPrefix;
        ctx.listPrefix = tag === "ol" ? "1." : "-";
        const out = `\n${kids()}\n`;
        ctx.listPrefix = prev;
        return out;
      }
      case "a": {
        const href = node.getAttribute("href") || "";
        const text = kids().trim();
        if (!text) return "";
        return href && href.startsWith("http") ? `[${text}](${href})` : text;
      }
      case "strong": case "b": {
        const t = kids().trim();
        return t ? `**${t}**` : "";
      }
      case "em": case "i": {
        const t = kids().trim();
        return t ? `*${t}*` : "";
      }
      case "code":
        return node.closest("pre") ? kids() : `\`${kids().trim()}\``;
      case "pre":
        return `\n\n\`\`\`\n${node.textContent.replace(/\n$/, "")}\n\`\`\`\n\n`;
      case "blockquote":
        return `\n\n> ${kids().trim().replace(/\n+/g, "\n> ")}\n\n`;
      case "img": {
        const alt = node.getAttribute("alt");
        return alt ? `![${alt}]` : "";
      }
      case "table": {
        const rows = [...node.querySelectorAll("tr")].map((tr) =>
          [...tr.querySelectorAll("th,td")]
            .map((c) => mdEscape(c.innerText).trim())
            .join(" | ")
        );
        if (!rows.length) return "";
        const header = rows[0];
        const sep = header.split(" | ").map(() => "---").join(" | ");
        return `\n\n| ${header} |\n| ${sep} |\n${rows.slice(1).map((r) => `| ${r} |`).join("\n")}\n\n`;
      }
      default:
        return kids();
    }
  }

  let md = walk(root, {})
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  md = `# ${document.title}\n\nSource: ${location.href}\n\n${md}`;

  // Copy — clipboard API first, execCommand fallback for unfocused docs.
  function copy(text) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
      }
    );
  }

  return copy(md).then((ok) => ({
    ok,
    tokens: Math.round(md.length / CHARS_PER_TOKEN),
    rawTokens: Math.round(rawLen / CHARS_PER_TOKEN)
  }));
}
