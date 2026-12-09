// SPDX-License-Identifier: GPL-3.0-or-later
// providers/generic.js - ONE config-driven provider for the "simple" chat sites
// (Claude, Grok, Perplexity, Alice, Google AI Mode). Exposes the same ZSProvider
// interface as the hand-written providers; everything site-specific lives in
// the SITES table below, so adding a site = adding one row (+ manifest match).
//
// Shared mechanics (validated live 2026-12 on the sites listed):
//  - Rich editors (ProseMirror/TipTap/Lexical) are filled with ONE synthetic
//    HTML paste (<br> per line, white-space:pre-wrap) - exact text, one
//    transaction (same technique as arena.js). Textareas use the native setter.
//  - Input lock = swallow the USER's trusted input events; our own synthetic
//    paste/keys are untrusted and pass. Never touches the site's attributes.
//  - Generating = a visible "Stop" button (localised label) OR reply growth in
//    the last GEN_IDLE_MS.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => {};

  // user/assistant: selectors of a turn's root. reply: the answer body inside an
  // assistant turn (optional). skip: extra subtree left out of turn text.
  // code: the code-block card to hide (its <pre> is found inside). fresh: path
  // regex of a not-yet-saved chat. when: the provider only activates if true.
  const SITES = [
    {
      id: "claude", displayName: "Claude", host: /^claude\.ai$/, url: "https://claude.ai/new",
      user: 'article[data-perf-row="human"]', assistant: 'article[data-perf-row="assistant"]',
      reply: ".standard-markdown", editor: "form .ProseMirror",
      send: 'form button[aria-label="Send message"], form button[type="submit"]',
      code: '[role="group"][aria-label$=" code"]', fresh: /^\/(new\/?)?$/,
    },
    {
      id: "grok", displayName: "Grok", host: /^(www\.)?grok\.com$/, url: "https://grok.com/",
      user: '[data-testid="user-message"]', assistant: '[data-testid="assistant-message"]',
      reply: "[data-response-markdown]", editor: "form .ProseMirror, form textarea",
      send: 'form button[type="submit"]', code: "[data-code-card]", fresh: /^\/?$/,
    },
    {
      id: "perplexity", displayName: "Perplexity", host: /^(www\.)?perplexity\.ai$/, url: "https://www.perplexity.ai/",
      user: '[data-message-bubble="right"]', assistant: "[data-workflow-final-text]",
      reply: ".prose", editor: '[data-lexical-editor="true"]', send: null, code: null, fresh: /^\/?$/,
      // Perplexity turns a long paste into a "paste.txt" attachment (its input
      // cap is 8000 chars), leaving the editor empty - that is success, not a
      // refused paste, so never re-type the text on top of it.
      pasteMayBecomeFile: true,
      // Input cap is 8000 chars; a far longer paste is silently dropped. The
      // system prompt (~12k) still goes through as an auto-attached file.
      maxChars: 7500,
    },
    {
      id: "alice", displayName: "Алиса", host: /^alice\.yandex\.ru$/, url: "https://alice.yandex.ru/",
      user: '[data-testid="message"][data-message-role="user"]',
      assistant: '[data-testid="message"][data-message-role="alice"]',
      reply: '[data-testid="markdown-text"]', editor: "textarea.AliceInput-Textarea",
      send: null, code: '[data-testid="codeblock"]', fresh: /^\/?$/, card: '[data-testid="standalone-input"]',
    },
    {
      id: "google", displayName: "Google AI Mode", host: /^www\.google\.com$/,
      url: "https://www.google.com/search?udm=50",
      // shortcut: only a page LOADED in AI Mode activates (udm=50); switching to
      // AI Mode inside an already-open search needs a reload of that tab.
      when: () => /(?:^|&)udm=50(?:&|$)/.test(location.search.slice(1)),
      // The visible query bubble is a role=heading span OUTSIDE the turn (in DOM
      // order before it); the turn repeats the query as an <h3>, skipped in text.
      user: 'span[role="heading"][aria-level="2"]', assistant: '[data-scope-id="turn"]',
      skip: "h3[data-ignore-copy]",
      reply: null, editor: "textarea", send: null, code: '[class*="aiModeUiCodeBlock"]', fresh: null,
    },
  ];
  const C = SITES.find((s) => s.host.test(location.hostname) && (!s.when || s.when()));
  if (!C) return null; // not an AI page (e.g. a normal Google search): core stays off

  const STOP_RE = /^(stop|stop response|stop generating|stop generation|остановить|прервать|остановить генерацию|остановить ответ|arrêter)\b/i;
  const SEND_RE = /^(send|send message|submit|отправить|envoyer)\b/i;
  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  // Role labels ("You said:", "Ты", "Я") must never prefix a turn: the core matches injected feedback with /^Output of/.
  const SKIP = ".zs-chip, .sr-only, .A11yHidden, [id^='turn-heading'], button, [aria-hidden='true'], style, script" + (C.skip ? ", " + C.skip : "");
  const BLOCK = /^(P|DIV|PRE|LI|UL|OL|H[1-6]|TR|TABLE|BLOCKQUOTE|SECTION|ARTICLE)$/;

  const timings = {
    GEN_IDLE_MS: 2500, REASON_IDLE_MS: 15000, WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000, STABLE_MS: 9000, RESPONSE_TIMEOUT_MS: 300000,
  };

  const visible = (e) => !!e && e.offsetParent !== null;
  const ours = (e) => !!e.closest("#zs-root");

  // ── Text ────────────────────────────────────────────────────────────────
  // textContent walk (innerText would drop the code blocks WE hide), with a
  // newline around block elements and CodeMirror lines rebuilt (cm-line divs).
  function textWithout(root, excludeSel) {
    if (!root) return "";
    const skip = SKIP + (excludeSel ? ", " + excludeSel : "");
    let t = "";
    const br = () => { if (t && !t.endsWith("\n")) t += "\n"; };
    const walk = (n) => {
      if (n.nodeType === 3) { t += n.nodeValue; return; }
      if (n.nodeType !== 1 || (n.matches && n.matches(skip))) return;
      if (n.tagName === "BR") { t += "\n"; return; }
      if (n.matches(".cm-content")) {
        br(); t += [...n.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n"); br(); return;
      }
      const block = BLOCK.test(n.tagName);
      if (block) br();
      for (const c of n.childNodes) walk(c);
      if (block) br();
    };
    walk(root);
    return t;
  }

  // ── Turns ───────────────────────────────────────────────────────────────
  const isUserItem = (it) => !!it && it.matches && it.matches(C.user);
  const isAssistantItem = (it) => !!it && it.matches && it.matches(C.assistant);
  function allItems() {
    return [...document.querySelectorAll(`${C.user}, ${C.assistant}`)].filter((e) => !ours(e));
  }
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => { const a = assistantItems(); return a[a.length - 1] || null; };
  const replyRoots = (it) => (C.reply && it.querySelectorAll(C.reply).length ? [...it.querySelectorAll(C.reply)] : [it]);
  const itemText = (it) => (!it ? "" : isAssistantItem(it) ? replyRoots(it).map((r) => textWithout(r)).join("\n") : textWithout(it));
  const classifyText = (it, ex) =>
    (!it ? "" : isAssistantItem(it) ? replyRoots(it).map((r) => textWithout(r, ex)).join("\n") : textWithout(it, ex));
  const chatIsEmpty = () => allItems().length === 0;
  const isFreshChat = () => chatIsEmpty() && !!getEditor();
  const conversationKey = () => {
    if (C.fresh && C.fresh.test(location.pathname)) return "";
    if (C.id === "google") return new URLSearchParams(location.search).get("mtid") || "";
    return location.pathname;
  };

  // ── Composer ────────────────────────────────────────────────────────────
  function getEditor() {
    for (const e of document.querySelectorAll(C.editor)) if (!ours(e) && visible(e)) return e;
    return null;
  }
  const isTextarea = (e) => !!e && e.tagName === "TEXTAREA";
  const editorText = () => { const e = getEditor(); return !e ? "" : isTextarea(e) ? e.value : e.textContent || ""; };
  // The rounded composer card around the editor (bar anchor / cover target).
  function composerFrame() {
    const ed = getEditor();
    if (!ed) return null;
    if (C.card && ed.closest(C.card)) return ed.closest(C.card);
    let n = ed;
    for (let i = 0; i < 10 && n && n !== document.body; i++, n = n.parentElement) {
      if (n.tagName === "FORM" || /rounded/.test(n.className || "")) return n;
    }
    return ed.parentElement;
  }
  const barAnchor = composerFrame;
  // Preferred: the bar as a real card right ABOVE the composer (sibling before
  // it). Anchored padding fails on sites whose composer hides its own padding
  // (Grok: the bar covered the input).
  function barMount() {
    const f = composerFrame();
    if (!f || !f.parentElement) return null;
    return { parent: f.parentElement, before: f, inside: false };
  }

  const btnLabel = (b) => (b.getAttribute("aria-label") || b.getAttribute("title") || "").trim();
  function stopButton() {
    for (const b of document.querySelectorAll("button")) if (!ours(b) && visible(b) && STOP_RE.test(btnLabel(b))) return b;
    return null;
  }
  function sendButton() {
    const host = composerFrame() || document;
    if (C.send) for (const b of document.querySelectorAll(C.send)) if (visible(b) && !STOP_RE.test(btnLabel(b))) return b;
    for (const root of [host, document]) {
      for (const b of root.querySelectorAll("button")) if (!ours(b) && visible(b) && SEND_RE.test(btnLabel(b))) return b;
    }
    return null;
  }
  const sendReady = () => { const b = sendButton(); return !!b && !b.disabled && b.getAttribute("aria-disabled") !== "true"; };

  let _locked = false;
  for (const type of ["beforeinput", "keydown", "paste", "drop"]) {
    document.addEventListener(type, (e) => {
      if (!_locked || !e.isTrusted) return;
      const ed = getEditor();
      if (ed && ed.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }
  const setInputLock = (on) => { _locked = !!on; };

  async function waitFor(pred, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (pred()) return true; await sleep(120); }
    return false;
  }

  async function setText(el, v) {
    el.focus();
    if (isTextarea(el)) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const dt = new DataTransfer();
    dt.setData("text/plain", v);
    dt.setData("text/html", `<p style="white-space:pre-wrap">${String(v).split("\n").map(esc).join("<br>")}</p>`);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    if (v.trim() && !C.pasteMayBecomeFile && !(await waitFor(() => (el.textContent || "").trim().length > 0, 3000))) {
      document.execCommand("insertText", false, v); // editor ignored the paste
    }
  }
  const pressEnter = (el) => {
    const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", o));
    el.dispatchEvent(new KeyboardEvent("keypress", o));
    el.dispatchEvent(new KeyboardEvent("keyup", o));
  };

  // Keep head + tail of an oversized tool result (never the system prompt).
  function fitToCap(text) {
    const cap = C.maxChars;
    if (!cap || text.length <= cap || text.startsWith(ZS.SYS_MARKER)) return text;
    const note = `

[...Studio Agent: ${text.length - cap} of ${text.length} characters omitted to fit ${C.displayName}'s input limit. Do NOT re-run the command; ask for a narrower query if you need the middle...]

`;
    const room = cap - note.length, head = Math.floor(room * 0.8);
    return text.slice(0, head) + note + text.slice(text.length - (room - head));
  }

  async function typeAndSend(text) {
    const ed = getEditor();
    if (!ed) throw new Error(`${C.displayName}: поле ввода не найдено`);
    await setText(ed, fitToCap(text));
    const ready = await waitFor(sendReady, 3000); // then fall back to Enter
    let sent = false;
    for (let i = 0; i < 4 && !sent; i++) {
      const cur = getEditor() || ed;
      if (sendReady()) { try { sendButton().click(); } catch {} } else pressEnter(cur);
      sent = await waitFor(() => editorText().trim() === "", 1500);
    }
    diag("generic.send", { site: C.id, ready, sent });
  }
  const stopGeneration = () => { const b = stopButton(); if (b) try { b.click(); } catch {} };

  // ── Generation ──────────────────────────────────────────────────────────
  const streamText = (it) => (it ? replyRoots(it).map((r) => r.textContent || "").join("\n") : "");
  const streamLen = (it) => streamText(it === undefined ? lastAssistant() : it).length;
  let _max = -1, _at = 0, _item = null;
  function sample() {
    const it = lastAssistant(), len = streamText(it).length, now = Date.now();
    if (it !== _item || len < _max - 400) { _item = it; _max = len; _at = now; return; }
    if (len > _max) { _max = len; _at = now; }
  }
  function isGenerating() {
    sample();
    return !!stopButton() || (_max > 1 && Date.now() - _at < timings.GEN_IDLE_MS);
  }
  const isHardGenerating = () => !!stopButton();
  const snapshot = () => ({ th: 0, rp: streamLen() });
  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    return { present: true, reply: itemText(item).trim(), thinking: "", item };
  }

  // ── Errors ──────────────────────────────────────────────────────────────
  const CONTEXT_RE = /conversation.{0,20}too long|context.{0,20}(limit|exceeded)|maximum.{0,20}context|message.{0,20}too long/i;
  function scanError() {
    for (const el of document.querySelectorAll('[role="alert"]')) {
      if (!visible(el) || el.closest(`${C.user}, ${C.assistant}`) || ours(el)) continue;
      const t = (el.innerText || "").trim();
      if (t.length > 8 && t.length < 600 && CONTEXT_RE.test(t)) return t.slice(0, 240);
    }
    return getEditor() ? null : "Поле ввода исчезло (сессия закончилась?).";
  }

  // ── Camouflage ──────────────────────────────────────────────────────────
  // Hide command code cards + bare command paragraphs; mark the turn with
  // .zs-cmd-mask so overlay.css re-hides re-rendered cards (html.zs-site-<id>).
  function findToolBlockSpot(item) {
    if (!item) return null;
    let hid = null;
    const hide = (el) => { el.classList.add("zs-tool-hide"); hid = hid || { parent: el.parentElement, ref: el }; };
    for (const r of replyRoots(item)) {
      for (const pre of r.querySelectorAll("pre")) {
        const wrap = (C.code && pre.closest(C.code)) || pre;
        if (!item.contains(wrap) || wrap.closest(".zs-chip") || !CMD_SHAPE.test(pre.textContent || "")) continue;
        hide(wrap);
        item.classList.add("zs-cmd-mask");
      }
      for (const el of r.children) {
        if (el.classList.contains("zs-chip") || el.classList.contains("zs-tool-hide") || el.querySelector("pre")) continue;
        const t = el.textContent || "";
        if (t.length < 600 && CMD_SHAPE.test(t)) hide(el);
      }
    }
    return hid;
  }

  // ── User intent hooks ───────────────────────────────────────────────────
  function installSendHooks(h) {
    const userSend = () => {
      if (h.isBlocked()) return;
      if (!h.isStarted()) { if (chatIsEmpty()) h.onBlockedAttempt(); return; }
      h.onUserMessage(assistantCount());
    };
    document.addEventListener("keydown", (e) => {
      if (!e.isTrusted || e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      const ed = getEditor();
      if (ed && ed.contains(e.target) && editorText().trim()) userSend();
    }, true);
    document.addEventListener("click", (e) => {
      if (!e.isTrusted || !getEditor()) return;
      const b = e.target && e.target.closest && e.target.closest("button");
      if (!b || ours(b)) return;
      if (STOP_RE.test(btnLabel(b))) { h.onNativeStop(); return; }
      if (b === sendButton() && !b.disabled) userSend();
    }, true);
  }

  return {
    id: C.id,
    displayName: C.displayName,
    supportsVision: false,
    timings,
    chipAtItemLevel: true,
    chipAppend: true,
    reliableCounts: false,
    init({ diag: d } = {}) { if (d) diag = d; },
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId: () => null, readAssistant,
    streamLen, snapshot,
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barAnchor, barMount,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow: isGenerating, isHardGenerating,
    enforceComposer: () => ({ ready: !!getEditor() }),
    ensureComposerReady: async () => ({ ready: !!getEditor() }),
    turnHalted: () => false, findContinueBtn: () => null, clickContinueBtn: () => false,
    scanError, isTooLongMsg: (t) => CONTEXT_RE.test(t), isBusyMsg: (t) => /something went wrong|try again later|rate limit|too many requests/i.test(t),
    attachImages: async () => false, clearAttachments: () => {}, conversationKey,
    installSendHooks, findToolBlockSpot,
    fitToCap, // exported for test-generic.js
  };
})();
