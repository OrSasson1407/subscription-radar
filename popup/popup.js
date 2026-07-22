document.getElementById("openDashboard").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard/dashboard.html") });
});

document.getElementById("testAuth").addEventListener("click", () => {
  const statusEl = document.getElementById("status");
  statusEl.textContent = "מתחבר...";

  chrome.identity.getAuthToken({ interactive: true }, (token) => {
    if (chrome.runtime.lastError || !token) {
      statusEl.textContent = "שגיאה: " + (chrome.runtime.lastError?.message || "אין token");
      console.error(chrome.runtime.lastError);
      return;
    }

    fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: "Bearer " + token }
    })
      .then((res) => res.json())
      .then((data) => {
        if (data.emailAddress) {
          statusEl.textContent = "מחובר בהצלחה: " + data.emailAddress + " (" + data.messagesTotal + " הודעות)";
        } else {
          statusEl.textContent = "תגובה לא צפויה: " + JSON.stringify(data);
        }
      })
      .catch((err) => {
        statusEl.textContent = "שגיאת רשת: " + err.message;
      });
  });
});