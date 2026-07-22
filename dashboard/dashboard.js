console.log("[Subscription Radar] dashboard loaded");

const KNOWN_SENDERS = {
  "netflix.com": "Netflix", "spotify.com": "Spotify", "disneyplus.com": "Disney+",
  "disney.com": "Disney+", "hbomax.com": "Max (HBO)", "max.com": "Max (HBO)",
  "apple.com": "Apple", "amazon.com": "Amazon Prime", "youtube.com": "YouTube Premium",
  "adobe.com": "Adobe", "dropbox.com": "Dropbox", "canva.com": "Canva",
  "patreon.com": "Patreon", "audible.com": "Audible", "nordvpn.com": "NordVPN",
  "expressvpn.com": "ExpressVPN", "openai.com": "ChatGPT Plus", "chatgpt.com": "ChatGPT Plus",
  "midjourney.com": "Midjourney", "notion.so": "Notion", "github.com": "GitHub",
  "atlassian.net": "Atlassian", "atlassian.com": "Atlassian", "grammarly.com": "Grammarly",
  "lovable.dev": "Lovable", "base44.com": "Base44"
};

const KEYWORDS = [
  "subscription", "renews", "renewal", "receipt", "invoice",
  "auto-renew", "payment confirmation", "monthly charge",
  "annual charge", "your bill", "מנוי", "חיוב חודשי",
  "קבלה", "חשבונית", "חידוש אוטומטי"
];

const MAX_MESSAGES = 300;
const MAX_BODY_CHARS = 6000;
const SCAN_OVERLAP_DAYS = 3; // re-cover a small buffer on incremental scans in case of clock skew / late-arriving mail

const SECOND_LEVEL_SUFFIXES = ["co", "com", "org", "net", "gov", "ac", "edu"];
function getRootDomain(domain) {
  if (!domain) return "";
  const parts = domain.split(".");
  if (parts.length <= 2) return domain;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (last.length === 2 && SECOND_LEVEL_SUFFIXES.includes(secondLast)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function extractDomain(fromHeader) {
  const match = fromHeader.match(/@([\w.-]+)/);
  return match ? match[1].toLowerCase() : "";
}

function getHeader(headers, name) {
  const h = headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

function base64UrlDecode(data) {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  try { return decodeURIComponent(escape(atob(normalized))); }
  catch (e) { try { return atob(normalized); } catch (e2) { return ""; } }
}

function extractPlainText(payload) {
  let text = "";
  if (payload.body && payload.body.data) text += base64UrlDecode(payload.body.data) + "\n";
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        text += base64UrlDecode(part.body.data) + "\n";
      } else if (part.mimeType === "text/html" && part.body?.data) {
        text += base64UrlDecode(part.body.data).replace(/<[^>]+>/g, " ") + "\n";
      } else if (part.parts) {
        text += extractPlainText(part) + "\n";
      }
    }
  }
  return text.slice(0, MAX_BODY_CHARS);
}

// --- זיהוי סכומים עם מטבע ---
const AMOUNT_REGEX = /(₪|\$|€|USD|ILS|NIS|EUR)\s?(\d{1,6}(?:[.,]\d{1,2})?)|(\d{1,6}(?:[.,]\d{1,2})?)\s?(₪|\$|€|USD|ILS|NIS|EUR)/gi;
const CURRENCY_MAP = { "₪": "ILS", "nis": "ILS", "ils": "ILS", "$": "USD", "usd": "USD", "€": "EUR", "eur": "EUR" };

function normalizeCurrency(sym) {
  return CURRENCY_MAP[sym.toLowerCase()] || sym.toUpperCase();
}

function extractAmounts(text) {
  if (!text) return [];
  const results = [];
  const re = new RegExp(AMOUNT_REGEX.source, "gi");
  let m;
  while ((m = re.exec(text)) !== null) {
    const sym = m[1] || m[4];
    const numStr = (m[2] || m[3] || "").replace(",", ".");
    const value = parseFloat(numStr);
    if (!sym || Number.isNaN(value)) continue;
    results.push({ raw: m[0].trim(), value, currency: normalizeCurrency(sym) });
  }
  return results;
}

const CURRENCY_LABELS = { ILS: "₪", USD: "$", EUR: "€" };
function formatAmount(amount) {
  if (!amount) return "—";
  const symbol = CURRENCY_LABELS[amount.currency] || amount.currency;
  return `${amount.value}${symbol}`;
}

function monthlyEquivalent(value, patternType) {
  if (patternType === "weekly") return value * 4.345;
  if (patternType === "yearly") return value / 12;
  return value; // monthly, or fallback for manual entries
}

function buildQuery(customSenders, customKeywords, sinceMs) {
  const allSenders = { ...KNOWN_SENDERS, ...customSenders };
  const allKeywords = [...KEYWORDS, ...customKeywords];
  const fromClauses = Object.keys(allSenders).map((d) => `from:${d}`);
  const keywordClauses = allKeywords.map((k) => (k.includes(" ") ? `"${k}"` : k));
  const timeClause = sinceMs
    ? `after:${Math.floor(sinceMs / 1000)}`
    : "newer_than:365d";
  return `(${[...fromClauses, ...keywordClauses].join(" OR ")}) ${timeClause}`;
}

async function getToken(interactive = true) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError || !token) reject(new Error(chrome.runtime.lastError?.message || "No token"));
      else resolve(token);
    });
  });
}

function apiError(status) {
  const err = new Error(`Gmail API error ${status}`);
  err.status = status;
  return err;
}

// Retries transient failures (429 / 5xx) with backoff, and on 401 drops the
// cached token and re-requests a fresh one before retrying.
async function withAuthRetry(makeRequest, { retries = 4, baseDelay = 500 } = {}) {
  let token = await getToken();
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await makeRequest(token);
    } catch (err) {
      lastErr = err;
      if (err.status === 401) {
        await new Promise((res) => chrome.identity.removeCachedAuthToken({ token }, res));
        token = await getToken();
      } else if (err.status === 429 || (err.status >= 500 && err.status < 600)) {
        await new Promise((res) => setTimeout(res, baseDelay * Math.pow(2, attempt)));
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function fetchMessageIds(query, statusEl) {
  let ids = [], pageToken = null;
  do {
    const data = await withAuthRetry(async (token) => {
      const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
      url.searchParams.set("q", query);
      url.searchParams.set("maxResults", "100");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
      if (!res.ok) throw apiError(res.status);
      return res.json();
    });
    if (data.messages) ids = ids.concat(data.messages.map((m) => m.id));
    pageToken = data.nextPageToken;
    statusEl.textContent = `נמצאו ${ids.length} הודעות מועמדות...`;
  } while (pageToken && ids.length < MAX_MESSAGES);
  return ids.slice(0, MAX_MESSAGES);
}

async function fetchMessageDetail(id) {
  return withAuthRetry(async (token) => {
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`);
    url.searchParams.set("format", "full");
    const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    if (!res.ok) throw apiError(res.status);
    return res.json();
  });
}

// --- ניתוח דפוס חזרה ---
function analyzePattern(dates) {
  const sorted = dates.map((d) => new Date(d)).sort((a, b) => a - b);
  if (sorted.length < 2) return { type: "single", avgGapDays: null, confidence: 0, nextExpectedDate: null };

  const gaps = [];
  for (let i = 1; i < sorted.length; i++) {
    gaps.push((sorted[i] - sorted[i - 1]) / (1000 * 60 * 60 * 24));
  }
  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;

  const consistent = gaps.filter((g) => Math.abs(g - avgGap) / avgGap < 0.35).length;
  const consistencyRatio = consistent / gaps.length;

  let type = "irregular";
  if (consistencyRatio >= 0.6) {
    if (avgGap >= 5 && avgGap <= 9) type = "weekly";
    else if (avgGap >= 25 && avgGap <= 35) type = "monthly";
    else if (avgGap >= 340 && avgGap <= 390) type = "yearly";
  }

  let nextExpectedDate = null;
  if (["weekly", "monthly", "yearly"].includes(type)) {
    nextExpectedDate = new Date(sorted[sorted.length - 1].getTime() + avgGap * 24 * 60 * 60 * 1000).toISOString();
  }

  return { type, avgGapDays: Math.round(avgGap), confidence: consistencyRatio, nextExpectedDate };
}

async function scanGmail() {
  const statusEl = document.getElementById("scanStatus");
  const scanBtn = document.getElementById("scanNow");
  scanBtn.disabled = true;

  try {
    statusEl.textContent = "טוען הגדרות...";
    const optionsData = await chrome.storage.local.get(["customSenders", "customKeywords"]);
    const existingData = await chrome.storage.local.get(["subscriptionData", "lastScanTime"]);
    const existingItems = existingData.subscriptionData || [];
    const sinceMs = existingData.lastScanTime ? existingData.lastScanTime - SCAN_OVERLAP_DAYS * 24 * 60 * 60 * 1000 : null;

    const query = buildQuery(optionsData.customSenders || {}, optionsData.customKeywords || [], sinceMs);
    statusEl.textContent = "מחפש הודעות רלוונטיות...";
    const ids = await fetchMessageIds(query, statusEl);

    const byId = new Map(existingItems.map((it) => [it.id, it]));
    let failures = 0;

    for (let i = 0; i < ids.length; i++) {
      statusEl.textContent = `סורק גוף הודעה ${i + 1} מתוך ${ids.length}...`;
      let detail;
      try {
        detail = await fetchMessageDetail(ids[i]);
      } catch (err) {
        console.error("[Subscription Radar] failed to fetch message", ids[i], err);
        failures++;
        continue; // skip this one message instead of aborting the whole scan
      }
      if (!detail.payload) continue;

      const from = getHeader(detail.payload.headers, "From");
      const subject = getHeader(detail.payload.headers, "Subject");
      const date = getHeader(detail.payload.headers, "Date");
      const domain = extractDomain(from);
      const rootDomain = getRootDomain(domain);
      const serviceName = KNOWN_SENDERS[rootDomain] || optionsData.customSenders?.[rootDomain] || null;
      const bodyText = extractPlainText(detail.payload);
      const amounts = extractAmounts(`${subject}\n${detail.snippet || ""}\n${bodyText}`);

      byId.set(ids[i], { id: ids[i], from, subject, date, domain, rootDomain, serviceName, amount: amounts[0] || null });
    }

    const items = Array.from(byId.values());
    await chrome.storage.local.set({ subscriptionData: items, lastScanTime: Date.now() });

    const failureNote = failures ? ` (${failures} הודעות נכשלו ודולגו)` : "";
    statusEl.textContent = `סריקה הושלמה: ${items.length} הודעות בסה"כ.${failureNote}`;
    await renderFromStorage();
    chrome.runtime.sendMessage({ type: "SUBSCRIPTION_RADAR_RECHECK" });
  } catch (err) {
    statusEl.textContent = "שגיאה: " + err.message;
    console.error(err);
  } finally {
    scanBtn.disabled = false;
  }
}

function groupByService(items, customServiceNames) {
  const groups = {};
  for (const item of items) {
    const key = customServiceNames[item.rootDomain] || item.serviceName || item.rootDomain || "לא ידוע";
    if (!groups[key]) {
      groups[key] = {
        serviceName: key, sender: item.from, amounts: [], dates: [], count: 0,
        rootDomain: item.rootDomain, isManual: false
      };
    }
    groups[key].count++;
    groups[key].dates.push(item.date);
    if (item.amount) groups[key].amounts.push({ date: item.date, ...item.amount });
  }
  for (const g of Object.values(groups)) {
    g.pattern = analyzePattern(g.dates);
    g.lastDate = g.dates.map((d) => new Date(d)).sort((a, b) => b - a)[0];
    const sortedAmounts = g.amounts.slice().sort((a, b) => new Date(b.date) - new Date(a.date));
    g.lastAmount = sortedAmounts[0] || null;
  }
  return Object.values(groups);
}

function manualToGroup(sub) {
  return {
    serviceName: sub.serviceName,
    sender: "(נוסף ידנית)",
    rootDomain: `manual:${sub.id}`,
    count: 1,
    isManual: true,
    manualId: sub.id,
    pattern: { type: sub.cycle, avgGapDays: null, confidence: 1, nextExpectedDate: new Date(sub.nextDate).toISOString() },
    lastDate: new Date(sub.nextDate),
    lastAmount: { value: sub.amountValue, currency: sub.currency }
  };
}

function computeTotals(groups, confirmations) {
  const totals = {};
  for (const g of groups) {
    const confirmed = g.isManual || confirmations[g.rootDomain] === true;
    if (!confirmed || !g.lastAmount) continue;
    if (!["weekly", "monthly", "yearly"].includes(g.pattern.type)) continue;
    const monthly = monthlyEquivalent(g.lastAmount.value, g.pattern.type);
    totals[g.lastAmount.currency] = (totals[g.lastAmount.currency] || 0) + monthly;
  }
  return totals;
}

function renderSummary(totals) {
  const box = document.getElementById("summaryBox");
  const totalsEl = document.getElementById("summaryTotals");
  const entries = Object.entries(totals);
  if (!entries.length) {
    box.style.display = "none";
    return;
  }
  box.style.display = "block";
  totalsEl.innerHTML = entries
    .map(([currency, value]) => {
      const symbol = CURRENCY_LABELS[currency] || currency;
      return `<span class="totalPill">${value.toFixed(2)}${symbol} / חודש (~${(value * 12).toFixed(2)}${symbol} / שנה)</span>`;
    })
    .join("");
}

let confirmations = {};
let customServiceNames = {};
let manualSubscriptions = [];
let lastGroups = [];
const PATTERN_LABELS = { weekly: "שבועי", monthly: "חודשי", yearly: "שנתי", irregular: "לא סדיר", single: "חד-פעמי" };

function confidenceBadge(confidence) {
  if (confidence >= 0.8) return `<span class="confidenceBadge high">גבוהה</span>`;
  if (confidence >= 0.6) return `<span class="confidenceBadge medium">בינונית</span>`;
  return `<span class="confidenceBadge low">נמוכה</span>`;
}

function formatNextExpected(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const daysUntil = Math.round((d.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
  const daysLabel = daysUntil >= 0 ? `בעוד ${daysUntil} ימים` : `לפני ${Math.abs(daysUntil)} ימים`;
  return `${d.toLocaleDateString("he-IL")} (${daysLabel})`;
}

async function persistServiceName(rootDomain, newName) {
  customServiceNames[rootDomain] = newName;
  await chrome.storage.local.set({ customServiceNames });
  await renderFromStorage();
}

function renderResults(groups) {
  lastGroups = groups;
  const allGroupsForCompute = [...groups, ...manualSubscriptions.map(manualToGroup)];
  renderSummary(computeTotals(allGroupsForCompute, confirmations));
  persistComputedGroups(allGroupsForCompute);

  const candidates = groups.filter((g) => ["weekly", "monthly", "yearly"].includes(g.pattern.type));
  const others = groups.filter((g) => !["weekly", "monthly", "yearly"].includes(g.pattern.type));

  const candTable = document.getElementById("candidatesTable");
  const candBody = document.getElementById("candidatesBody");
  candBody.innerHTML = "";
  for (const g of candidates.sort((a, b) => b.count - a.count)) {
    const state = confirmations[g.rootDomain];
    const row = document.createElement("tr");
    row.innerHTML = `
      <td><input class="serviceNameInput" data-domain="${g.rootDomain}" value="${g.serviceName}" /></td>
      <td>${g.sender}</td>
      <td><span class="patternBadge ${g.pattern.type}">${PATTERN_LABELS[g.pattern.type]}</span></td>
      <td>${confidenceBadge(g.pattern.confidence)}</td>
      <td>${g.pattern.avgGapDays ?? "—"}</td>
      <td>${g.count}</td>
      <td>${formatAmount(g.lastAmount)}</td>
      <td>${g.lastDate.toLocaleDateString("he-IL")}</td>
      <td>${formatNextExpected(g.pattern.nextExpectedDate)}</td>
      <td>
        <button class="markBtn yes ${state === true ? "selected" : ""}" data-domain="${g.rootDomain}" data-value="true">✓ מנוי</button>
        <button class="markBtn no ${state === false ? "selected" : ""}" data-domain="${g.rootDomain}" data-value="false">✕ לא</button>
      </td>
    `;
    candBody.appendChild(row);
  }
  candTable.style.display = candidates.length ? "table" : "none";

  const othTable = document.getElementById("othersTable");
  const othBody = document.getElementById("othersBody");
  othBody.innerHTML = "";
  for (const g of others.sort((a, b) => b.count - a.count)) {
    const row = document.createElement("tr");
    row.innerHTML = `<td>${g.serviceName}</td><td>${g.sender}</td><td>${g.count}</td><td>${g.lastDate.toLocaleDateString("he-IL")}</td>`;
    othBody.appendChild(row);
  }
  othTable.style.display = others.length ? "table" : "none";

  document.querySelectorAll(".markBtn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const domain = e.target.dataset.domain;
      const value = e.target.dataset.value === "true";
      confirmations[domain] = value;
      await chrome.storage.local.set({ serviceConfirmations: confirmations });
      chrome.runtime.sendMessage({ type: "SUBSCRIPTION_RADAR_RECHECK" });
      renderResults(groups);
    });
  });

  document.querySelectorAll(".serviceNameInput").forEach((input) => {
    input.addEventListener("change", async (e) => {
      const domain = e.target.dataset.domain;
      const newName = e.target.value.trim();
      if (newName) await persistServiceName(domain, newName);
    });
  });
}

async function persistComputedGroups(allGroups) {
  const computedGroups = allGroups.map((g) => ({
    serviceName: g.serviceName,
    rootDomain: g.rootDomain,
    confirmed: g.isManual || confirmations[g.rootDomain] === true,
    pattern: g.pattern,
    nextExpectedDate: g.pattern.nextExpectedDate,
    lastAmount: g.lastAmount
  }));
  await chrome.storage.local.set({ computedGroups });
}

function renderManual() {
  const table = document.getElementById("manualTable");
  const body = document.getElementById("manualBody");
  body.innerHTML = "";
  for (const sub of manualSubscriptions) {
    const row = document.createElement("tr");
    row.innerHTML = `
      <td>${sub.serviceName}</td>
      <td>${sub.amountValue}${CURRENCY_LABELS[sub.currency] || sub.currency}</td>
      <td>${PATTERN_LABELS[sub.cycle] || sub.cycle}</td>
      <td>${new Date(sub.nextDate).toLocaleDateString("he-IL")}</td>
      <td><button class="deleteManualBtn" data-id="${sub.id}">מחק</button></td>
    `;
    body.appendChild(row);
  }
  table.style.display = manualSubscriptions.length ? "table" : "none";

  body.querySelectorAll(".deleteManualBtn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      manualSubscriptions = manualSubscriptions.filter((s) => s.id !== e.target.dataset.id);
      await chrome.storage.local.set({ manualSubscriptions });
      renderManual();
      renderResults(lastGroups);
    });
  });
}

document.getElementById("manualForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const sub = {
    id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    serviceName: document.getElementById("manualName").value.trim(),
    amountValue: parseFloat(document.getElementById("manualAmount").value),
    currency: document.getElementById("manualCurrency").value,
    cycle: document.getElementById("manualCycle").value,
    nextDate: document.getElementById("manualNextDate").value
  };
  if (!sub.serviceName || Number.isNaN(sub.amountValue) || !sub.nextDate) return;
  manualSubscriptions.push(sub);
  await chrome.storage.local.set({ manualSubscriptions });
  document.getElementById("manualForm").reset();
  renderManual();
  renderResults(lastGroups);
  chrome.runtime.sendMessage({ type: "SUBSCRIPTION_RADAR_RECHECK" });
});

function toCsvValue(value) {
  const str = String(value ?? "");
  if (/[",\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function exportCsv() {
  const rows = [["שירות", "שולח", "דפוס", "ודאות", "מס' הודעות", "סכום אחרון", "מטבע", "הודעה אחרונה", "חידוש צפוי", "מאושר כמנוי"]];
  for (const g of lastGroups) {
    rows.push([
      g.serviceName,
      g.sender,
      PATTERN_LABELS[g.pattern.type] || g.pattern.type,
      g.pattern.confidence != null ? Math.round(g.pattern.confidence * 100) + "%" : "",
      g.count,
      g.lastAmount ? g.lastAmount.value : "",
      g.lastAmount ? g.lastAmount.currency : "",
      g.lastDate ? g.lastDate.toISOString().slice(0, 10) : "",
      g.pattern.nextExpectedDate ? new Date(g.pattern.nextExpectedDate).toISOString().slice(0, 10) : "",
      confirmations[g.rootDomain] === true ? "כן" : confirmations[g.rootDomain] === false ? "לא" : ""
    ]);
  }
  for (const sub of manualSubscriptions) {
    rows.push([sub.serviceName, "(ידני)", PATTERN_LABELS[sub.cycle] || sub.cycle, "100%", "", sub.amountValue, sub.currency, "", new Date(sub.nextDate).toISOString().slice(0, 10), "כן"]);
  }

  const csv = "\uFEFF" + rows.map((r) => r.map(toCsvValue).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `subscription-radar-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

document.getElementById("exportCsv").addEventListener("click", exportCsv);

async function renderFromStorage() {
  const data = await chrome.storage.local.get([
    "subscriptionData", "lastScanTime", "serviceConfirmations",
    "customServiceNames", "manualSubscriptions"
  ]);
  confirmations = data.serviceConfirmations || {};
  customServiceNames = data.customServiceNames || {};
  manualSubscriptions = data.manualSubscriptions || [];
  renderManual();

  if (data.subscriptionData && data.subscriptionData.length) {
    document.getElementById("scanStatus").textContent =
      `סריקה אחרונה: ${new Date(data.lastScanTime).toLocaleString("he-IL")} (${data.subscriptionData.length} הודעות)`;
    renderResults(groupByService(data.subscriptionData, customServiceNames));
  } else {
    renderResults([]);
  }
}

document.getElementById("scanNow").addEventListener("click", scanGmail);
renderFromStorage();
