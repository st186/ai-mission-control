// AI Mission Control — popup. Renders the live session list and refreshes
// every second while open.

function fmtElapsed(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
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

function fmtAgo(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

function render(sessions) {
  const list = document.getElementById("sessions");
  const empty = document.getElementById("empty");
  list.innerHTML = "";

  const entries = Object.entries(sessions);
  empty.hidden = entries.length > 0;

  // Running sessions first, then most recently finished.
  entries.sort(([, a], [, b]) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
  });

  for (const [tabId, s] of entries) {
    const li = document.createElement("li");
    li.className = "session";

    let stateClass = "idle";
    let stateText = "idle";
    if (s.running) {
      stateClass = "running";
      stateText = s.since ? `running ${fmtElapsed(Date.now() - s.since)}` : "running";
    } else if (s.finishedAt) {
      stateClass = "done";
      stateText = `done ${fmtAgo(Date.now() - s.finishedAt)}`;
    }

    const dot = document.createElement("span");
    dot.className = `dot ${stateClass}`;

    const info = document.createElement("div");
    info.className = "info";
    const provider = document.createElement("div");
    provider.className = "provider";
    provider.textContent = s.provider;
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = s.title || "";
    info.append(provider, title);

    if (s.tokens > 0 && s.contextLimit) {
      const pct = Math.min(100, (s.tokens / s.contextLimit) * 100);
      const bar = document.createElement("div");
      bar.className = "tokenbar";
      const fill = document.createElement("span");
      fill.style.width = pct.toFixed(1) + "%";
      fill.style.background = meterColor(pct);
      bar.appendChild(fill);
      const label = document.createElement("div");
      label.className = "tokens";
      label.textContent = `~${fmtTokens(s.tokens)} / ${fmtTokens(s.contextLimit)} context (${pct < 1 ? "<1" : Math.round(pct)}%)`;
      info.append(bar, label);

      if (pct >= 60) {
        const distill = document.createElement("button");
        distill.className = "distill";
        distill.textContent = "⚡ Copy distill prompt";
        distill.title =
          "Copies a prompt that asks the AI to summarize this conversation into a brief you can paste into a fresh chat";
        distill.addEventListener("click", async (e) => {
          e.stopPropagation();
          const resp = await chrome.tabs
            .sendMessage(Number(tabId), { type: "get-distill-prompt" })
            .catch(() => null);
          if (resp?.prompt) {
            await navigator.clipboard.writeText(resp.prompt);
            distill.textContent = "Copied ✓ — paste it in that chat";
          } else {
            distill.textContent = "Tab not responding — refresh it";
          }
        });
        info.append(distill);
      }
    }

    const status = document.createElement("span");
    status.className = `status ${stateClass}`;
    status.textContent = stateText;

    li.append(dot, info, status);
    li.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "focus-tab", tabId: Number(tabId) });
      window.close();
    });
    list.appendChild(li);
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: "get-sessions" }, (sessions) => {
    if (!chrome.runtime.lastError) render(sessions || {});
  });
}

const alwaysNotify = document.getElementById("alwaysNotify");
chrome.storage.sync.get("alwaysNotify").then(({ alwaysNotify: v }) => {
  alwaysNotify.checked = !!v;
});
alwaysNotify.addEventListener("change", () => {
  chrome.storage.sync.set({ alwaysNotify: alwaysNotify.checked });
});

const showMeter = document.getElementById("showMeter");
chrome.storage.sync.get({ showMeter: true }).then(({ showMeter: v }) => {
  showMeter.checked = !!v;
});
showMeter.addEventListener("change", () => {
  chrome.storage.sync.set({ showMeter: showMeter.checked });
});

document.getElementById("openConverter").addEventListener("click", () => {
  chrome.tabs.create({
    url: chrome.runtime.getURL("src/converter/converter.html")
  });
  window.close();
});

// Plan status + tokens-saved counter (the number that sells Pro later).
chrome.runtime.sendMessage({ type: "get-license" }, (lic) => {
  if (chrome.runtime.lastError || !lic) return;
  const el = document.getElementById("planStatus");
  if (lic.tokensSavedTotal > 0) {
    const saved = document.createElement("div");
    saved.className = "saved";
    saved.textContent = `💰 ~${fmtTokens(lic.tokensSavedTotal)} tokens saved with conversions`;
    el.appendChild(saved);
  }
  if (!lic.enabled) return; // paywall off — no plan UI
  const plan = document.createElement("div");
  plan.className = "saved";
  plan.textContent = lic.pro
    ? "⭐ Pro — unlimited conversions"
    : `Free plan — ${lic.conversions}/${lic.freeLimit} conversions used this month`;
  el.appendChild(plan);
  if (!lic.pro) {
    const up = document.createElement("button");
    up.id = "upgrade";
    up.textContent = "⭐ Upgrade to Pro";
    up.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "open-payment" });
      window.close();
    });
    el.appendChild(up);
  }
});

refresh();
setInterval(refresh, 1000);
