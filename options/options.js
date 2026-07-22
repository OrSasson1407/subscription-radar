let customSenders = {};
let customKeywords = [];

function showSaved() {
  const note = document.getElementById("savedNote");
  note.textContent = "נשמר.";
  setTimeout(() => { note.textContent = ""; }, 1500);
}

async function persist() {
  await chrome.storage.local.set({ customSenders, customKeywords });
  showSaved();
}

function renderSenders() {
  const body = document.getElementById("senderBody");
  body.innerHTML = "";
  for (const [domain, name] of Object.entries(customSenders)) {
    const row = document.createElement("tr");
    row.innerHTML = `<td>${domain}</td><td>${name}</td><td><button class="removeBtn" data-domain="${domain}">הסר</button></td>`;
    body.appendChild(row);
  }
  body.querySelectorAll(".removeBtn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      delete customSenders[e.target.dataset.domain];
      renderSenders();
      await persist();
    });
  });
}

function renderKeywords() {
  const list = document.getElementById("keywordList");
  list.innerHTML = "";
  customKeywords.forEach((kw, idx) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${kw}</span><button class="removeBtn" data-idx="${idx}">הסר</button>`;
    list.appendChild(li);
  });
  list.querySelectorAll(".removeBtn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      customKeywords.splice(Number(e.target.dataset.idx), 1);
      renderKeywords();
      await persist();
    });
  });
}

document.getElementById("senderForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const domain = document.getElementById("senderDomain").value.trim().toLowerCase();
  const name = document.getElementById("senderName").value.trim();
  if (!domain || !name) return;
  customSenders[domain] = name;
  document.getElementById("senderForm").reset();
  renderSenders();
  await persist();
});

document.getElementById("keywordForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const kw = document.getElementById("keywordInput").value.trim();
  if (!kw) return;
  if (!customKeywords.includes(kw)) customKeywords.push(kw);
  document.getElementById("keywordForm").reset();
  renderKeywords();
  await persist();
});

(async function init() {
  const data = await chrome.storage.local.get(["customSenders", "customKeywords"]);
  customSenders = data.customSenders || {};
  customKeywords = data.customKeywords || [];
  renderSenders();
  renderKeywords();
})();
