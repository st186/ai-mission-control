// PDF → Markdown converter page. Runs pdf.js locally; nothing is uploaded.

import * as pdfjsLib from "../../vendor/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
  "vendor/pdf.worker.min.mjs"
);

const $ = (id) => document.getElementById(id);
const CHARS_PER_TOKEN = 4;

let currentName = "document";
let fromHandoff = false; // opened via the attach-toast on an AI tab

// ---------- text extraction ----------

// Rebuild lines from pdf.js text items using their y-coordinates, then merge
// lines into paragraphs. Heuristic, but good enough for token savings.
async function extractPageLines(page) {
  const content = await page.getTextContent();
  const rows = new Map(); // rounded y -> [{x, str}]
  for (const item of content.items) {
    if (!item.str) continue;
    const y = Math.round(item.transform[5]);
    // Merge items within 2px vertically into the same row.
    let key = y;
    for (const k of rows.keys()) {
      if (Math.abs(k - y) <= 2) { key = k; break; }
    }
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push({ x: item.transform[4], str: item.str });
  }
  return [...rows.entries()]
    .sort((a, b) => b[0] - a[0]) // PDF y-axis points up
    .map(([, items]) =>
      items
        .sort((a, b) => a.x - b.x)
        .map((i) => i.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean);
}

// Drop headers/footers: lines repeated on most pages, and bare page numbers.
function stripBoilerplate(pages) {
  if (pages.length < 4) return pages;
  const freq = new Map();
  for (const lines of pages) {
    for (const line of new Set(lines)) {
      freq.set(line, (freq.get(line) || 0) + 1);
    }
  }
  const threshold = Math.ceil(pages.length * 0.6);
  return pages.map((lines) =>
    lines.filter(
      (l) =>
        !(freq.get(l) >= threshold && l.length < 120) &&
        !/^(page\s*)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i.test(l)
    )
  );
}

function linesToMarkdown(pages) {
  const out = [];
  for (const lines of pages) {
    let para = "";
    for (const line of lines) {
      // Numbered section headings ("3.", "2.1 Results") become ## headings.
      if (/^\d+(\.\d+)*\.?\s+[A-Z]/.test(line) && line.length < 80) {
        if (para) { out.push(para); para = ""; }
        out.push(`## ${line}`);
        continue;
      }
      para = para ? para + " " + line : line;
      // Sentence-final punctuation ends the paragraph.
      if (/[.!?:]["')\]]?$/.test(line)) {
        out.push(para);
        para = "";
      }
    }
    if (para) out.push(para);
  }
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------- CSV ----------

// Minimal RFC-4180-ish parser: quoted fields, escaped quotes, CRLF.
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function csvToMarkdown(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return text.trim();
  const [header, ...data] = rows;
  const SAMPLE = 20;

  const mdTable = (rws) =>
    `| ${header.join(" | ")} |\n| ${header.map(() => "---").join(" | ")} |\n` +
    rws.map((r) => `| ${r.join(" | ")} |`).join("\n");

  // Small file → full table. Big file → schema + sample + column stats.
  if (data.length <= 50) return mdTable(data);

  const stats = header.map((h, col) => {
    const values = data.map((r) => r[col] ?? "");
    const nonEmpty = values.filter((v) => v !== "");
    const numeric = nonEmpty.filter((v) => v !== "" && !isNaN(Number(v)));
    const distinct = new Set(nonEmpty).size;
    let s = `- **${h}**: ${distinct} distinct values`;
    if (numeric.length === nonEmpty.length && nonEmpty.length > 0) {
      const nums = numeric.map(Number);
      s += `, numeric, min ${Math.min(...nums)}, max ${Math.max(...nums)}`;
    }
    if (nonEmpty.length < data.length) {
      s += `, ${data.length - nonEmpty.length} empty`;
    }
    return s;
  });

  return (
    `## Dataset summary\n\n${data.length} rows × ${header.length} columns.\n\n` +
    `### Columns\n\n${stats.join("\n")}\n\n` +
    `### First ${SAMPLE} rows\n\n${mdTable(data.slice(0, SAMPLE))}\n\n` +
    `*(${data.length - SAMPLE} more rows omitted — ask if you need specific slices.)*`
  );
}

// ---------- JSON ----------

function jsonSchema(value, depth = 0) {
  if (depth > 4) return "…";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `array<${jsonSchema(value[0], depth + 1)}> (${value.length} items)`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .slice(0, 30)
      .map(([k, v]) => `${" ".repeat((depth + 1) * 2)}${k}: ${jsonSchema(v, depth + 1)}`);
    return `{\n${entries.join("\n")}\n${" ".repeat(depth * 2)}}`;
  }
  return typeof value;
}

function jsonToMarkdown(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("Not valid JSON: " + e.message);
  }
  const isBigArray = Array.isArray(data) && data.length > 20;
  const sample = isBigArray ? data.slice(0, 5) : data;
  const sampleJson = JSON.stringify(sample, null, 1);

  if (!isBigArray && sampleJson.length < 4000) {
    // Small enough — just compact it (1-space indent tokenizes far better).
    return "```json\n" + sampleJson + "\n```";
  }
  return (
    `## JSON structure\n\n\`\`\`\n${jsonSchema(data)}\n\`\`\`\n\n` +
    `## Representative sample${isBigArray ? ` (first 5 of ${data.length} items)` : ""}\n\n` +
    "```json\n" + sampleJson.slice(0, 8000) + "\n```" +
    (sampleJson.length > 8000 ? "\n\n*(sample truncated)*" : "")
  );
}

// ---------- licensing ----------

async function checkQuota() {
  const lic = await chrome.runtime
    .sendMessage({ type: "can-convert" })
    .catch(() => ({ allowed: true })); // background unreachable — fail open
  if (lic?.allowed) return true;
  setStatus("");
  $("drop").style.display = "none";
  const panel = document.createElement("div");
  panel.style.cssText =
    "background:#22222c;border:1px solid #e8833a;border-radius:12px;padding:24px;text-align:center";
  panel.innerHTML =
    `<h2 style="margin-bottom:8px">You've used your free conversions for this month</h2>` +
    `<p style="color:#9a9aa8;margin-bottom:16px">Pro gives you unlimited conversions — and keeps saving you tokens on every upload.</p>`;
  const btn = document.createElement("button");
  btn.textContent = "Upgrade to Pro";
  btn.addEventListener("click", () =>
    chrome.runtime.sendMessage({ type: "open-payment" })
  );
  panel.appendChild(btn);
  document.body.insertBefore(panel, $("status"));
  return false;
}

function recordConversion(md) {
  // Rough savings estimate: raw uploads typically cost ~2.5× the markdown.
  const mdTokens = Math.round(md.length / CHARS_PER_TOKEN);
  chrome.runtime
    .sendMessage({
      type: "record-conversion",
      tokensSaved: Math.round(mdTokens * 1.5)
    })
    .catch(() => {});
}

// ---------- dispatch ----------

async function convert(arrayBuffer, name) {
  if (!(await checkQuota())) return;
  currentName = name.replace(/\.(pdf|csv|json)$/i, "") || "document";

  if (/\.csv$/i.test(name)) {
    try {
      const md = csvToMarkdown(new TextDecoder().decode(arrayBuffer));
      showResult(md, 1);
      setStatus("");
    } catch (e) {
      setStatus(`CSV conversion failed: ${e.message}`);
    }
    return;
  }

  if (/\.json$/i.test(name)) {
    try {
      const md = jsonToMarkdown(new TextDecoder().decode(arrayBuffer));
      showResult(md, 1);
      setStatus("");
    } catch (e) {
      setStatus(e.message);
    }
    return;
  }

  setStatus("Reading PDF…");
  try {
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      setStatus(`Extracting page ${i} / ${pdf.numPages}…`);
      pages.push(await extractPageLines(await pdf.getPage(i)));
    }
    const md = linesToMarkdown(stripBoilerplate(pages));
    if (!md) {
      setStatus(
        "No selectable text found — this looks like a scanned PDF. OCR support is on the roadmap."
      );
      return;
    }
    showResult(md, pdf.numPages);
    setStatus("");
  } catch (e) {
    setStatus(`Conversion failed: ${e.message}`);
  }
}

// ---------- UI ----------

function setStatus(s) {
  $("status").textContent = s;
}

function fmtTokens(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

function showResult(md, pageCount) {
  // Tell the AI tab this came from that its markdown is ready, so it can
  // remind the user to swap out the original attachment.
  if (fromHandoff) {
    chrome.runtime.sendMessage({
      type: "md-ready",
      name: currentName,
      // Cap the payload; past this the user still has copy/download here.
      md: md.length <= 4 * 1024 * 1024 ? md : null
    });
  }
  const tokens = Math.round(md.length / CHARS_PER_TOKEN);
  $("statTokens").textContent = "~" + fmtTokens(tokens);
  $("statWords").textContent = fmtTokens(md.split(/\s+/).length);
  $("statPages").textContent = String(pageCount);
  $("statSavings").textContent = "50–70%";
  $("stats").classList.add("shown-flex");
  $("output").value = md;
  $("output").classList.add("shown");
  $("actions").classList.add("shown-flex");
  recordConversion(md);
}

$("drop").addEventListener("click", () => $("file").click());
$("drop").addEventListener("dragover", (e) => {
  e.preventDefault();
  $("drop").classList.add("hover");
});
$("drop").addEventListener("dragleave", () => $("drop").classList.remove("hover"));
$("drop").addEventListener("drop", async (e) => {
  e.preventDefault();
  $("drop").classList.remove("hover");
  const f = e.dataTransfer.files?.[0];
  if (f) convert(await f.arrayBuffer(), f.name);
});
$("file").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (f) convert(await f.arrayBuffer(), f.name);
});

$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("output").value);
  $("copy").textContent = "Copied ✓";
  setTimeout(() => ($("copy").textContent = "Copy Markdown"), 1500);
});

$("download").addEventListener("click", () => {
  const blob = new Blob([$("output").value], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = currentName + ".md";
  a.click();
  URL.revokeObjectURL(a.href);
});

// If a file was handed off from an AI tab, convert it immediately.
chrome.storage.session.get("pendingFile").then(async ({ pendingFile }) => {
  if (!pendingFile?.dataUrl) return;
  chrome.storage.session.remove("pendingFile");
  fromHandoff = true;
  const res = await fetch(pendingFile.dataUrl);
  convert(await res.arrayBuffer(), pendingFile.name);
});
