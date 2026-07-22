console.log("[Subscription Radar] background service worker loaded");

const CHECK_ALARM = "subscriptionRadarRenewalCheck";
const NOTIFY_WINDOW_DAYS = 3;
const NOTIFIED_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days

chrome.runtime.onInstalled.addListener(() => {
  console.log("[Subscription Radar] extension installed");
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: 720 });
  checkRenewals();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: 720 });
  checkRenewals();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) checkRenewals();
});

// Allows the dashboard to ask for an immediate check right after a scan.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "SUBSCRIPTION_RADAR_RECHECK") {
    checkRenewals();
  }
});

async function checkRenewals() {
  try {
    const data = await chrome.storage.local.get(["computedGroups", "notifiedRenewals"]);
    const groups = data.computedGroups || [];
    const notified = { ...(data.notifiedRenewals || {}) };
    const now = Date.now();

    for (const g of groups) {
      if (!g.confirmed || !g.nextExpectedDate) continue;

      const next = new Date(g.nextExpectedDate).getTime();
      if (Number.isNaN(next)) continue;

      const daysUntil = (next - now) / (1000 * 60 * 60 * 24);
      const renewalKey = `${g.rootDomain}:${new Date(g.nextExpectedDate).toISOString().slice(0, 10)}`;

      if (daysUntil >= 0 && daysUntil <= NOTIFY_WINDOW_DAYS && !notified[renewalKey]) {
        const amountText = g.lastAmount ? ` (${g.lastAmount.value}${g.lastAmount.currency})` : "";
        const daysText = Math.round(daysUntil) === 0 ? "היום" : `בעוד ${Math.round(daysUntil)} ימים`;

        chrome.notifications.create(`renewal-${renewalKey}`, {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: `${g.serviceName} מתחדש בקרוב`,
          message: `${g.serviceName} צפוי להתחדש ${daysText}${amountText}.`,
          priority: 1
        });
        notified[renewalKey] = now;
      }
    }

    for (const key of Object.keys(notified)) {
      if (now - notified[key] > NOTIFIED_TTL_MS) delete notified[key];
    }

    await chrome.storage.local.set({ notifiedRenewals: notified });
  } catch (err) {
    console.error("[Subscription Radar] checkRenewals failed", err);
  }
}
