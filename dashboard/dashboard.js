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

const AMOUNT_REGEX = /(?:₪|\$|€|USD|ILS|NIS|EUR)\s?\d{1,6}(?:[.,]\d{1,2})?|\d{1,6}(?:[.,]\d{1,2})?\s?(?:₪|\$|€|USD|ILS|NIS|EUR)/gi;
function extractAmount(text) {
  if (!text) return null;
  const matches = text.match(AMOUNT_REGEX);
  if (!matches || !matches.length) return null;
  const counts = {};
  for (const m of matches) { const k = m.replace(/\s+/g, ""); counts[k] = (counts[k] || 0) + 1; }
  let best = null, bestCount = 0;
  for (const [k, c] of Object.entries(counts)) if (c > bestCount) { best = k; bestCount = c; }
  return best;
}

function buildQuery() {
  const fromClauses = Object.keys(KNOWN_SENDERS).map((d) => `from:${d}`);
  const keywordClauses = KEYWORDS.map((k) => (k.includes(" ") ? `"${k}"` : k));
  return `(${[...fromClauses, ...keywordClauses].join(" OR ")}) newer_than:365d`;
}

async function getToken() {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: true }, (token) => {
      if (chrome.runtime.lastError || !token) reject(new Error(chrome.runtime.lastError?.message || "No token"));
      else resolve(token);
    });
  });
}

async function fetchMessageIds(token, query, statusEl) {
  let ids = [], pageToken = null;
  do {
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    url.searchParams.set("q", query);
    url.searchParams.set("maxResults", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    const data = await res.json();
    if (data.messages) ids = ids.concat(data.messages.map((m) => m.id));
    pageToken = data.nextPageToken;
    statusEl.textContent = `נמצאו ${ids.length} הודעות מועמדות...`;
  } while (pageToken && ids.length < MAX_MESSAGES);
  return ids.slice(0, MAX_MESSAGES);
}

async function fetchMessageDetail(token, id) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`);
  url.searchParams.set("format", "full");
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  return res.json();
}

// --- ניתוח דפוס חזרה ---
function analyzePattern(dates) {
  const sorted = dates.map((d) => new Date(d)).sort((a, b) => a - b);
  if (sorted.length < 2) return { type: "single", avgGapDays: null };

  const gaps = [];
  for (let i = 1; i < sorted.length; i++) {
    gaps.push((sorted[i] - sorted[i - 1]) / (1000 * 60 * 60 * 24));
  }
  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;

  // בדיקת עקביות: כמה מהמרווחים קרובים לממוצע (סטייה של עד 30%)
  const consistent = gaps.filter((g) => Math.abs(g - avgGap) / avgGap < 0.35).length;
  const consistencyRatio = consistent / gaps.length;

  let type = "irregular";
  if (consistencyRatio >= 0.6) {
    if (avgGap >= 5 && avgGap <= 9) type = "weekly";
    else if (avgGap >= 25 && avgGap <= 35) type = "monthly";
    else if (avgGap >= 340 && avgGap <= 390) type = "yearly";
  }

  return { type, avgGapDays: Math.round(avgGap) };
}

async function scanGmail() {
  const statusEl = document.getElementById("scanStatus");
  const scanBtn = document.getElementById("scanNow");
  scanBtn.disabled = true;

  try {
    statusEl.textContent = "מתחבר...";
    const token = await getToken();
    const query = buildQuery();
    statusEl.textContent = "מחפש הודעות רלוונטיות...";
    const ids = await fetchMessageIds(token, query, statusEl);

    const items = [];
    for (let i = 0; i < ids.length; i++) {
      statusEl.textContent = `סורק גוף הודעה ${i + 1} מתוך ${ids.length}...`;
      const detail = await fetchMessageDetail(token, ids[i]);
      if (!detail.payload) continue;

      const from = getHeader(detail.payload.headers, "From");
      const subject = getHeader(detail.payload.headers, "Subject");
      const date = getHeader(detail.payload.headers, "Date");
      const domain = extractDomain(from);
      const rootDomain = getRootDomain(domain);
      const serviceName = KNOWN_SENDERS[rootDomain] || null;
      const bodyText = extractPlainText(detail.payload);
      const amount = extractAmount(`${subject}\n${detail.snippet || ""}\n${bodyText}`);

      items.push({ id: ids[i], from, subject, date, domain, rootDomain, serviceName, amount });
    }

    await chrome.storage.local.set({ subscriptionData: items, lastScanTime: Date.now() });
    statusEl.textContent = `סריקה הושלמה: ${items.length} הודעות נותחו.`;
    await renderFromStorage();
  } catch (err) {
    statusEl.textContent = "שגיאה: " + err.message;
    console.error(err);
  } finally {
    scanBtn.disabled = false;
  }
}

function groupByService(items) {
  const groups = {};
  for (const item of items) {
    const key = item.serviceName || item.rootDomain || "לא ידוע";
    if (!groups[key]) {
      groups[key] = { serviceName: key, sender: item.from, amounts: [], dates: [], count: 0, rootDomain: item.rootDomain };
    }
    groups[key].count++;
    groups[key].dates.push(item.date);
    if (item.amount) groups[key].amounts.push(item.amount);
  }
  for (const g of Object.values(groups)) {
    g.pattern = analyzePattern(g.dates);
    g.lastDate = g.dates.map((d) => new Date(d)).sort((a, b) => b - a)[0];
  }
  return Object.values(groups);
}

let confirmations = {};
const PATTERN_LABELS = { weekly: "שבועי", monthly: "חודשי", yearly: "שנתי", irregular: "לא סדיר", single: "חד-פעמי" };

function renderResults(groups) {
  const candidates = groups.filter((g) => ["weekly", "monthly", "yearly"].includes(g.pattern.type));
  const others = groups.filter((g) => !["weekly", "monthly", "yearly"].includes(g.pattern.type));

  const candTable = document.getElementById("candidatesTable");
  const candBody = document.getElementById("candidatesBody");
  candBody.innerHTML = "";
  for (const g of candidates.sort((a, b) => b.count - a.count)) {
    const amount = g.amounts.length ? g.amounts[0] : "—";
    const state = confirmations[g.rootDomain];
    const row = document.createElement("tr");
    row.innerHTML = `
      <td>${g.serviceName}</td>
      <td>${g.sender}</td>
      <td><span class="patternBadge ${g.pattern.type}">${PATTERN_LABELS[g.pattern.type]}</span></td>
      <td>${g.pattern.avgGapDays ?? "—"}</td>
      <td>${g.count}</td>
      <td>${amount}</td>
      <td>${g.lastDate.toLocaleDateString("he-IL")}</td>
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
      renderResults(groups);
    });
  });
}

async function renderFromStorage() {
  const data = await chrome.storage.local.get(["subscriptionData", "lastScanTime", "serviceConfirmations"]);
  confirmations = data.serviceConfirmations || {};
  if (data.subscriptionData && data.subscriptionData.length) {
    document.getElementById("scanStatus").textContent =
      `סריקה אחרונה: ${new Date(data.lastScanTime).toLocaleString("he-IL")} (${data.subscriptionData.length} הודעות)`;
    renderResults(groupByService(data.subscriptionData));
  }
}

document.getElementById("scanNow").addEventListener("click", scanGmail);
renderFromStorage();