// SPDX-License-Identifier: GPL-3.0-or-later
const SUPPORTED_HOSTS = [
  "chat.deepseek.com", "deepseek.com", "chatgpt.com", "chat.openai.com",
  "gemini.google.com", "www.kimi.ai", "kimi.ai",
  "chat.z.ai", "chat.qwen.ai", "arena.ai", "www.meta.ai", "meta.ai",
  "app.all-hands.dev", "claude.ai", "grok.com", "www.perplexity.ai", "perplexity.ai", "alice.yandex.ru",
];
const DEFAULT_AI_URL = "https://chat.deepseek.com/";

document.getElementById("ver").textContent = `v${chrome.runtime.getManifest().version}`;

function render(s) {
  const dot = document.getElementById("dot");
  const state = document.getElementById("state");
  const tools = document.getElementById("tools");
  const servers = document.getElementById("servers");
  const list = s.servers || [];
  const up = list.filter((x) => x.alive).length;
  const mcpOk = s.connected && (s.mcpAlive || up > 0 || s.tools > 0);
  const studioOff = mcpOk && s.studio === false; // MCP up but no Studio attached
  const ok = mcpOk && !studioOff;
  dot.className = "dot " + (s.connected ? (ok ? "on" : "warn") : "");
  state.textContent = s.connected
    ? (ok ? "Подключено · Roblox Studio готова"
        : studioOff ? "Studio не подключена · включите MCP-сервер в Studio"
        : "Мост работает · откройте Roblox Studio")
    : "Мост не запущен";
  tools.textContent = s.connected ? `Доступно команд: ${s.tools || 0}` : "Запустите start.bat";
  servers.textContent = s.connected
    ? list.map((x) => `${x.alive ? "●" : "○"} ${x.id} (${x.alive ? "команд: " + x.tools : "не работает"})`).join("\n")
    : "";
}

function refresh() {
  // lastError must be touched or Chrome logs an uncaught "Receiving end does
  // not exist" when the service worker is mid-restart (after an extension update).
  chrome.runtime.sendMessage({ type: "status" }, (s) => { void chrome.runtime.lastError; if (s) render(s); });
}

document.getElementById("reconnect").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "reconnect" }, () => setTimeout(refresh, 600));
});
document.getElementById("restart").addEventListener("click", (e) => {
  e.target.textContent = "Перезапуск…";
  chrome.runtime.sendMessage({ type: "restart_mcp" }, () => {
    e.target.textContent = "⟳ Перезапустить сервер Roblox";
    setTimeout(refresh, 600);
  });
});
document.getElementById("settings").addEventListener("click", () => {
  // Opens a tab like the other buttons (chrome.tabs), but tries the in-page
  // panel on an already-open supported AI tab first, so opening it doesn't
  // require a conversation to already be started there.
  chrome.tabs.query({}, (tabs) => {
    const isSupported = (t) => { try { return SUPPORTED_HOSTS.includes(new URL(t.url).hostname); } catch { return false; } };
    const active = tabs.find((t) => t.active && isSupported(t));
    const anySupported = active || tabs.find(isSupported);
    if (anySupported) {
      // The tab may simply have no content script (unsupported URL left open,
      // page predates an extension reload). Without a catch that rejects the
      // promise with "Receiving end does not exist" (the exact popup error users
      // saw on 1.7.0). Fall back to opening a fresh supported tab instead.
      const ping = chrome.tabs.sendMessage(anySupported.id, { type: "zs-open-menu" });
      if (ping && ping.catch) ping.catch(() => chrome.tabs.create({ url: DEFAULT_AI_URL }));
      chrome.tabs.update(anySupported.id, { active: true });
    } else {
      chrome.tabs.create({ url: DEFAULT_AI_URL });
    }
  });
});

// Master on/off switch (persisted; background reloads the open chat tabs).
const enabledBox = document.getElementById("enabled");
const enabledTxt = document.getElementById("enabledTxt");
const showEnabled = (on) => {
  enabledBox.checked = on;
  enabledTxt.textContent = on ? "Расширение включено" : "Расширение выключено";
};
chrome.storage.local.get("zsDisabled").then((r) => showEnabled(!r.zsDisabled));
enabledBox.addEventListener("change", () => {
  showEnabled(enabledBox.checked);
  chrome.runtime.sendMessage({ type: "set_enabled", enabled: enabledBox.checked }, () => void chrome.runtime.lastError);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "zs-status") render(msg);
});
refresh();
setInterval(refresh, 2000);
