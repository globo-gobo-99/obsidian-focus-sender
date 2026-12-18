/* eslint-disable no-undef */
"use strict";

const {
  ItemView,
  MarkdownView,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  requestUrl,
} = require("obsidian");

const VIEW_TYPE_ECHO_BOTTLE = "echo-bottle-view";

const DEFAULT_SETTINGS = {
  endpointUrl: "http://127.0.0.1:8765",
  bearerToken: "",
  deviceLabel: "",
  passiveEnabled: true,
  receiveNavigationEnabled: true,
  autoJumpEnabled: false,
  autoPeekAccessory: false,
  accessoryHeight: 112,
  accessoryTarget: "accessory",
  hideSidebarFooter: true,
};

const ALLOWED_ACCESSORY_TARGETS = new Set(["accessory", "gremlin", "shell"]);

function normalizeAccessoryTarget(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return ALLOWED_ACCESSORY_TARGETS.has(normalized) ? normalized : "accessory";
}

function clampAccessoryHeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 112;
  return Math.max(78, Math.min(340, Math.round(n)));
}

const PASSIVE_DEBOUNCE_MS = 1500;
const PASSIVE_DEDUPE_MS = 10000;

function inferDeviceLabel() {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (Platform.isIosApp || /iPad|iPhone/i.test(ua)) {
    if (/iPad/i.test(ua) || (Platform.isTablet && !/iPhone/i.test(ua))) {
      return "iPad";
    }
    return "iPhone";
  }
  if (Platform.isAndroidApp) {
    return Platform.isTablet ? "Android Tablet" : "Android";
  }
  if (Platform.isMacOS) return "Mac";
  if (Platform.isWin) return "Windows";
  if (Platform.isLinux) return "Linux";
  return Platform.isMobile ? "Mobile" : "Desktop";
}

class EchoBottleView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.stageHostEl = null;
    this.iframeEl = null;
    this.accessoryDividerEl = null;
    this.accessoryDrawerEl = null;
    this.accessoryIframeEl = null;
    this.accessoryOpen = false;
    this._accessoryPinned = false;
    this._accessoryAutoCollapseTimer = null;
    this.accessoryBtnEl = null;
    this.inputEl = null;
    this._streamSource = null;
    this._streamRetryTimer = null;
    this._onWindowMessage = null;
    this._isPaused = false;
  }

  getViewType() {
    return VIEW_TYPE_ECHO_BOTTLE;
  }

  getDisplayText() {
    return "Echo Bottle v1.3.0";
  }

  getIcon() {
    return "sparkles";
  }

  buildIframeUrl() {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return "";
    const tok = (this.plugin.settings.bearerToken || "").trim();
    const tokPart = tok ? `&token=${encodeURIComponent(tok)}` : "";
    return `${base}/term?embed=1&target=gremlin${tokPart}`;
  }

  getAccessoryTarget() {
    return normalizeAccessoryTarget(
      this.plugin && this.plugin.settings ? this.plugin.settings.accessoryTarget : "accessory"
    );
  }

  buildAccessoryIframeUrl(overrideTarget = null) {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return "";
    const target = overrideTarget ? normalizeAccessoryTarget(overrideTarget) : this.getAccessoryTarget();
    const tok = (this.plugin.settings.bearerToken || "").trim();
    const tokPart = tok ? `&token=${encodeURIComponent(tok)}` : "";
    return `${base}/term?embed=1&target=${encodeURIComponent(target)}${tokPart}`;
  }

  updateAccessoryButtonUI() {
    if (!this.accessoryBtnEl) return;
    this.accessoryBtnEl.textContent = "⊞";
    this.accessoryBtnEl.style.borderColor = this.accessoryOpen
      ? "rgba(92, 225, 230, 0.72)"
      : "rgba(92, 225, 230, 0.35)";
    this.accessoryBtnEl.style.background = this.accessoryOpen
      ? "rgba(92, 225, 230, 0.22)"
      : "rgba(9, 18, 22, 0.86)";
    this.accessoryBtnEl.style.color = this.accessoryOpen ? "#5ce1e6" : "#8be9ed";
    this.accessoryBtnEl.style.opacity = this.accessoryOpen ? "0.95" : "0.55";
    this.accessoryBtnEl.title = this.accessoryOpen
      ? "Hide <accessory> panel"
      : "Show <accessory> panel";
  }

  unmountMainIframe() {
    if (this.iframeEl) {
      try {
        this.iframeEl.src = "about:blank";
      } catch (_) {
        // ignore unload errors
      }
      this.iframeEl.remove();
      this.iframeEl = null;
    }
  }

  mountMainIframe() {
    if (!this.stageHostEl) return;
    this.unmountMainIframe();
    this.stageHostEl.empty();

    const iframeUrl = this.buildIframeUrl();
    if (!iframeUrl) {
      const empty = this.stageHostEl.createDiv({
        text: "Set Endpoint URL in Echo Focus Sender settings, then reopen Echo Bottle.",
      });
      empty.style.padding = "16px";
      empty.style.fontSize = "12px";
      empty.style.color = "#94a3b8";
      empty.style.flex = "1";
      return;
    }

    const iframe = this.stageHostEl.createEl("iframe", {
      attr: {
        src: iframeUrl,
        allow: "clipboard-read; clipboard-write",
      },
    });
    iframe.style.border = "none";
    iframe.style.width = "100%";
    iframe.style.flex = "1";
    iframe.style.minHeight = "0";
    iframe.style.background = "#050a0c";
    iframe.style.display = "block";
    this.iframeEl = iframe;
  }

  clearAccessoryAutoCollapseTimer() {
    if (this._accessoryAutoCollapseTimer !== null) {
      window.clearTimeout(this._accessoryAutoCollapseTimer);
      this._accessoryAutoCollapseTimer = null;
    }
  }

  unmountAccessoryIframe() {
    if (this.accessoryIframeEl) {
      try {
        this.accessoryIframeEl.src = "about:blank";
      } catch (_) {
        // ignore unload errors
      }
      this.accessoryIframeEl.remove();
      this.accessoryIframeEl = null;
    }
  }

  getAccessoryHeight() {
    return clampAccessoryHeight(
      this.plugin && this.plugin.settings ? this.plugin.settings.accessoryHeight : 112
    );
  }

  setAccessoryOpen(open, { pinned = null } = {}) {
    if (pinned !== null) {
      this._accessoryPinned = Boolean(pinned);
    }
    if (!this.accessoryDrawerEl) {
      this.accessoryOpen = Boolean(open);
      this.updateAccessoryButtonUI();
      return;
    }
    if (open) {
      const url = this.buildAccessoryIframeUrl();
      if (!url) {
        new Notice("Echo Bottle: configure Endpoint URL in settings");
        return;
      }
      this.accessoryOpen = true;
      if (this.accessoryDividerEl) {
        this.accessoryDividerEl.style.display = "flex";
      }
      this.accessoryDrawerEl.style.display = "flex";
      this.accessoryDrawerEl.style.height = `${this.getAccessoryHeight()}px`;
      if (!this.accessoryIframeEl) {
        this.accessoryDrawerEl.empty();
        const iframe = this.accessoryDrawerEl.createEl("iframe", {
          attr: {
            src: url,
            allow: "clipboard-read; clipboard-write",
          },
        });
        iframe.style.border = "none";
        iframe.style.width = "100%";
        iframe.style.height = "100%";
        iframe.style.flex = "1";
        iframe.style.display = "block";
        iframe.style.background = "#050a0c";
        this.accessoryIframeEl = iframe;
      }
    } else {
      this.clearAccessoryAutoCollapseTimer();
      this.accessoryOpen = false;
      this._accessoryPinned = false;
      this.unmountAccessoryIframe();
      this.accessoryDrawerEl.empty();
      if (this.accessoryDividerEl) {
        this.accessoryDividerEl.style.display = "none";
      }
      this.accessoryDrawerEl.style.display = "none";
      this.accessoryDrawerEl.style.height = "0";
    }
    this.updateAccessoryButtonUI();
  }

  toggleAccessoryPanel() {
    if (this.accessoryOpen) {
      this.setAccessoryOpen(false, { pinned: false });
    } else {
      this.clearAccessoryAutoCollapseTimer();
      this.setAccessoryOpen(true, { pinned: true });
    }
  }

  openAccessoryTarget(target) {
    const normalized = normalizeAccessoryTarget(target);
    const url = this.buildAccessoryIframeUrl(normalized);
    if (!url) {
      new Notice("Echo Bottle: configure Endpoint URL in settings");
      return;
    }
    this.clearAccessoryAutoCollapseTimer();
    if (this.accessoryOpen && this.accessoryIframeEl) {
      this._accessoryPinned = true;
      if (this.accessoryIframeEl.src !== url) {
        this.accessoryIframeEl.src = url;
      }
      this.updateAccessoryButtonUI();
    } else {
      this.setAccessoryOpen(true, { pinned: true });
    }
  }

  peekAccessory(ttlMs = 12000) {
    if (!this.plugin || !this.plugin.settings || !this.plugin.settings.autoPeekAccessory) {
      return;
    }
    if (this._accessoryPinned) {
      return;
    }
    this.setAccessoryOpen(true);
    this.clearAccessoryAutoCollapseTimer();
    this._accessoryAutoCollapseTimer = window.setTimeout(() => {
      this._accessoryAutoCollapseTimer = null;
      if (!this._accessoryPinned) {
        this.setAccessoryOpen(false, { pinned: false });
      }
    }, ttlMs);
  }

  reloadIframe() {
    this.mountMainIframe();
    if (this.accessoryOpen && this.accessoryIframeEl) {
      const accUrl = this.buildAccessoryIframeUrl();
      if (accUrl) {
        const sep = accUrl.includes("?") ? "&" : "?";
        this.accessoryIframeEl.src = `${accUrl}${sep}_r=${Date.now()}`;
      }
    }
    this.reconnectBottleStream();
    this.plugin.syncSidebarFooterClass();
    window.requestAnimationFrame(() => this.plugin.syncSidebarFooterClass());
  }

  postContext(payload) {
    if (!this.iframeEl || !this.iframeEl.contentWindow || !payload) return;
    try {
      this.iframeEl.contentWindow.postMessage(payload, "*");
    } catch (_) {
      // ignore cross-origin / detached iframe errors
    }
  }

  setPaused(paused) {
    const next = Boolean(paused);
    if (this._isPaused === next) return;
    this._isPaused = next;
    const msg = { type: next ? "pause" : "resume" };
    for (const frame of [this.iframeEl, this.accessoryIframeEl]) {
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.postMessage(msg, "*");
        } catch (_) {
          // ignore cross-origin / detached iframe errors
        }
      }
    }
  }

  closeBottleStream() {
    if (this._streamRetryTimer !== null) {
      window.clearTimeout(this._streamRetryTimer);
      this._streamRetryTimer = null;
    }
    if (this._streamSource) {
      try {
        this._streamSource.close();
      } catch (_) {
        // ignore close errors
      }
      this._streamSource = null;
    }
  }

  reconnectBottleStream() {
    this.closeBottleStream();
    if (!this.plugin || !this.plugin.settings || !this.plugin.settings.autoPeekAccessory) {
      return;
    }
    if (typeof EventSource === "undefined") return;
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return;

    const url = `${base}/v2/events?topics=inbound_msg`;
    try {
      const es = new EventSource(url);
      this._streamSource = es;
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data || "{}");
          if (msg && typeof msg === "object") {
            this.handleBottleEvent(msg);
          }
        } catch (_) {
          // ignore malformed SSE payload
        }
      };
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          this.closeBottleStream();
          this._streamRetryTimer = window.setTimeout(() => {
            this.reconnectBottleStream();
          }, 12000);
        }
      };
    } catch (_) {
      // fail open offline
    }
  }

  handleBottleEvent(msg) {
    if (msg.type === "inbound_msg") {
      if (this.plugin && this.plugin.settings && this.plugin.settings.autoPeekAccessory) {
        const ttlS = typeof msg.ttl_s === "number" && msg.ttl_s > 0 ? msg.ttl_s : 12;
        this.peekAccessory(Math.round(ttlS * 1000));
      }
    }
  }

  async sendToEcho(rawText, { includeSelection = true } = {}) {
    const msg = (rawText || "").trim();
    if (!msg) return;
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Bottle: configure Endpoint URL in settings");
      return;
    }

    this.plugin.pushContextToBottle(null);
    const focusPayload = this.plugin.buildFocusPayload(null);
    await this.plugin.sendActiveFocus({ manual: false, requireSelection: false, force: true });

    const fileLabel =
      (focusPayload && focusPayload.path) ||
      (this.plugin._lastKnownFile && this.plugin._lastKnownFile.path) ||
      "Obsidian";
    let outbound = `[Obsidian: ${fileLabel}] ${msg}`;
    if (includeSelection && focusPayload && focusPayload.selection_preview) {
      const sel = focusPayload.selection_preview.slice(0, 400);
      outbound += `\nSelection: "${sel}"`;
    }

    if (this.plugin && this.plugin.settings && this.plugin.settings.autoPeekAccessory) {
      this.peekAccessory(12000);
    }
    try {
      await requestUrl({
        url: `${base}/v2/voice/send`,
        method: "POST",
        headers: this.plugin.getAuthHeaders(),
        body: JSON.stringify({
          text: outbound,
          source: "obsidian",
          device: this.plugin.getDeviceLabel(),
        }),
        throw: true,
      });
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Echo send failed: ${detail}`);
    }
  }

  async onOpen() {
    const container = this.contentEl;
    container.empty();
    container.style.display = "flex";
    container.style.flexDirection = "column";
    container.style.height = "100%";
    container.style.padding = "0";
    container.style.margin = "0";
    container.style.overflow = "hidden";
    container.style.background = "#050a0c";

    // 1. Full-bleed 100% edge-to-edge Unified Echo CRT Stage (zero top bar)
    const stageWrap = container.createDiv({ cls: "echo-bottle-stage-wrap" });
    stageWrap.style.position = "relative";
    stageWrap.style.flex = "1";
    stageWrap.style.minHeight = "0";
    stageWrap.style.width = "100%";
    stageWrap.style.display = "flex";
    stageWrap.style.flexDirection = "column";
    stageWrap.style.overflow = "hidden";
    stageWrap.style.background = "#050a0c";

    const stageHost = stageWrap.createDiv({ cls: "echo-bottle-stage-host" });
    stageHost.style.flex = "1";
    stageHost.style.minHeight = "0";
    stageHost.style.width = "100%";
    stageHost.style.display = "flex";
    stageHost.style.flexDirection = "column";
    stageHost.style.overflow = "hidden";
    stageHost.style.background = "#050a0c";
    this.stageHostEl = stageHost;
    this.mountMainIframe();

    // Floating bottom-right PIP / <accessory> toggle pill (matches ⋯ glass pill styling)
    const pipBtn = stageWrap.createEl("button", {
      text: "⊞",
      cls: "echo-bottle-pip-btn",
      attr: { type: "button", title: "Toggle <accessory> panel" },
    });
    pipBtn.style.position = "absolute";
    pipBtn.style.bottom = "6px";
    pipBtn.style.right = "6px";
    pipBtn.style.zIndex = "6";
    pipBtn.style.height = "20px";
    pipBtn.style.minWidth = "24px";
    pipBtn.style.padding = "0 6px";
    pipBtn.style.display = "inline-flex";
    pipBtn.style.alignItems = "center";
    pipBtn.style.justifyContent = "center";
    pipBtn.style.fontSize = "12px";
    pipBtn.style.fontWeight = "700";
    pipBtn.style.lineHeight = "18px";
    pipBtn.style.borderRadius = "999px";
    pipBtn.style.border = "1px solid rgba(92, 225, 230, 0.35)";
    pipBtn.style.background = "rgba(9, 18, 22, 0.86)";
    pipBtn.style.backdropFilter = "blur(4px)";
    pipBtn.style.webkitBackdropFilter = "blur(4px)";
    pipBtn.style.color = "#8be9ed";
    pipBtn.style.cursor = "pointer";
    pipBtn.style.touchAction = "manipulation";
    pipBtn.style.boxShadow = "none";
    pipBtn.style.transition = "opacity 140ms ease, background 140ms ease, border-color 140ms ease";
    pipBtn.addEventListener("pointerenter", () => {
      pipBtn.style.opacity = "1";
    });
    pipBtn.addEventListener("pointerleave", () => {
      pipBtn.style.opacity = this.accessoryOpen ? "0.95" : "0.55";
    });
    pipBtn.addEventListener("click", () => {
      this.toggleAccessoryPanel();
    });
    this.accessoryBtnEl = pipBtn;
    this.updateAccessoryButtonUI();

    // Listen for <accessory> target persistence from embedded libghostty iframe
    this._onWindowMessage = (ev) => {
      if (!ev || !ev.data || typeof ev.data !== "object") return;
      if (
        ev.data.type === "echo_term_target" &&
        this.accessoryIframeEl &&
        ev.source === this.accessoryIframeEl.contentWindow
      ) {
        const rawTarget = String(ev.data.target || "").trim().toLowerCase();
        if (ALLOWED_ACCESSORY_TARGETS.has(rawTarget) && this.plugin && this.plugin.settings) {
          if (this.plugin.settings.accessoryTarget !== rawTarget) {
            this.plugin.settings.accessoryTarget = rawTarget;
            this.plugin.saveSettings().catch(() => {});
          }
        }
      }
    };
    window.addEventListener("message", this._onWindowMessage);

    // 4. Touch-friendly Draggable Divider + Collapsible <accessory> Drawer
    const accessoryDivider = container.createDiv({ cls: "echo-bottle-accessory-divider" });
    accessoryDivider.style.display = "none";
    accessoryDivider.style.height = "12px";
    accessoryDivider.style.minHeight = "12px";
    accessoryDivider.style.width = "100%";
    accessoryDivider.style.flexShrink = "0";
    accessoryDivider.style.alignItems = "center";
    accessoryDivider.style.justifyContent = "center";
    accessoryDivider.style.cursor = "row-resize";
    accessoryDivider.style.touchAction = "none";
    accessoryDivider.style.userSelect = "none";
    accessoryDivider.style.background = "#0b1016";
    accessoryDivider.style.borderTop = "1px solid rgba(255, 255, 255, 0.08)";
    accessoryDivider.title = "Drag to resize <accessory> panel";

    const dividerPill = accessoryDivider.createDiv({ cls: "echo-bottle-accessory-pill" });
    dividerPill.style.width = "36px";
    dividerPill.style.height = "3px";
    dividerPill.style.borderRadius = "999px";
    dividerPill.style.background = "rgba(148, 163, 184, 0.45)";
    dividerPill.style.pointerEvents = "none";
    dividerPill.style.transition = "background 120ms ease";
    this.accessoryDividerEl = accessoryDivider;

    let draggingDivider = false;
    let dragStartY = 0;
    let dragStartH = 112;
    let dragCurrentH = 112;
    let dragRafId = null;

    const setIframePointerEvents = (value) => {
      if (this.iframeEl) this.iframeEl.style.pointerEvents = value;
      if (this.accessoryIframeEl) this.accessoryIframeEl.style.pointerEvents = value;
    };

    const applyDraggedHeight = (h) => {
      dragCurrentH = clampAccessoryHeight(h);
      if (this.accessoryDrawerEl) {
        this.accessoryDrawerEl.style.height = `${dragCurrentH}px`;
      }
    };

    accessoryDivider.addEventListener("pointerdown", (ev) => {
      if (!this.accessoryOpen || !this.accessoryDrawerEl) return;
      ev.preventDefault();
      draggingDivider = true;
      dragStartY = ev.clientY;
      const rect = this.accessoryDrawerEl.getBoundingClientRect();
      dragStartH = rect && rect.height ? rect.height : this.getAccessoryHeight();
      dragCurrentH = clampAccessoryHeight(dragStartH);
      dividerPill.style.background = "#5ce1e6";
      setIframePointerEvents("none");
      try {
        accessoryDivider.setPointerCapture(ev.pointerId);
      } catch (_) {
        // ignore capture errors
      }
    });

    accessoryDivider.addEventListener("pointermove", (ev) => {
      if (!draggingDivider) return;
      ev.preventDefault();
      dragCurrentH = clampAccessoryHeight(dragStartH + (dragStartY - ev.clientY));
      if (dragRafId === null) {
        dragRafId = window.requestAnimationFrame(() => {
          dragRafId = null;
          applyDraggedHeight(dragCurrentH);
        });
      }
    });

    const finishDividerDrag = (ev) => {
      if (!draggingDivider) return;
      draggingDivider = false;
      if (dragRafId !== null) {
        window.cancelAnimationFrame(dragRafId);
        dragRafId = null;
      }
      applyDraggedHeight(dragCurrentH);
      dividerPill.style.background = "rgba(148, 163, 184, 0.45)";
      setIframePointerEvents("");
      try {
        if (ev && typeof ev.pointerId === "number") {
          accessoryDivider.releasePointerCapture(ev.pointerId);
        }
      } catch (_) {
        // ignore release errors
      }
      if (this.plugin && this.plugin.settings) {
        this.plugin.settings.accessoryHeight = dragCurrentH;
        this.plugin.saveSettings().catch(() => {});
      }
    };

    accessoryDivider.addEventListener("pointerup", finishDividerDrag);
    accessoryDivider.addEventListener("pointercancel", finishDividerDrag);

    const accessoryDrawer = container.createDiv({ cls: "echo-bottle-accessory-drawer" });
    accessoryDrawer.style.display = "none";
    accessoryDrawer.style.height = "0";
    accessoryDrawer.style.flexShrink = "0";
    accessoryDrawer.style.flexDirection = "column";
    accessoryDrawer.style.width = "100%";
    accessoryDrawer.style.background = "#050a0c";
    accessoryDrawer.style.overflow = "hidden";
    this.accessoryDrawerEl = accessoryDrawer;
    this.accessoryOpen = false;
    this._accessoryPinned = false;

    // 5. Slim Inline Mini-Composer docked flush at bottom (no 56px gap over Obsidian footer)
    const composer = container.createDiv({ cls: "echo-bottle-composer" });
    composer.style.display = "flex";
    composer.style.alignItems = "center";
    composer.style.gap = "4px";
    composer.style.padding = "5px 6px 6px";
    composer.style.background = "#0b1016";
    composer.style.borderTop = "1px solid rgba(255, 255, 255, 0.06)";
    composer.style.flexShrink = "0";

    const input = composer.createEl("input", {
      attr: {
        type: "text",
        placeholder: "Ask Echo…",
        autocomplete: "off",
      },
    });
    input.style.flex = "1";
    input.style.minWidth = "0";
    input.style.height = "26px";
    input.style.padding = "0 8px";
    input.style.fontSize = "12px";
    input.style.borderRadius = "6px";
    input.style.border = "1px solid rgba(255, 255, 255, 0.14)";
    input.style.background = "#141c27";
    input.style.color = "#f1f5f9";
    this.inputEl = input;

    const sendBtn = composer.createEl("button", {
      text: "➤",
      attr: { type: "button", title: "Send message to Echo" },
    });
    sendBtn.style.height = "26px";
    sendBtn.style.padding = "0 9px";
    sendBtn.style.fontSize = "12px";
    sendBtn.style.borderRadius = "6px";
    sendBtn.style.border = "1px solid rgba(92, 225, 230, 0.45)";
    sendBtn.style.background = "rgba(92, 225, 230, 0.14)";
    sendBtn.style.color = "#5ce1e6";
    sendBtn.style.cursor = "pointer";
    sendBtn.style.boxShadow = "none";

    const submitComposer = async () => {
      const val = (input.value || "").trim();
      if (!val) return;
      input.value = "";
      await this.sendToEcho(val, { includeSelection: true });
    };

    sendBtn.addEventListener("click", submitComposer);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submitComposer();
      }
    });

    this.reconnectBottleStream();
    this.plugin.syncSidebarFooterClass();
    window.requestAnimationFrame(() => this.plugin.syncSidebarFooterClass());
  }

  async onClose() {
    if (this._onWindowMessage) {
      window.removeEventListener("message", this._onWindowMessage);
      this._onWindowMessage = null;
    }
    this.closeBottleStream();
    this.clearAccessoryAutoCollapseTimer();
    this.unmountAccessoryIframe();
    this.unmountMainIframe();
    this.stageHostEl = null;
    this.accessoryDividerEl = null;
    this.accessoryDrawerEl = null;
    this.accessoryOpen = false;
    this._accessoryPinned = false;
    this.accessoryBtnEl = null;
    this.inputEl = null;
    this.plugin.syncSidebarFooterClass();
    window.setTimeout(() => this.plugin.syncSidebarFooterClass(), 0);
  }
}

class EchoFocusSenderPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this._debounceTimer = null;
    this._lastPassiveKey = "";
    this._lastPassiveAt = 0;
    this._navSource = null;
    this._navRetryTimer = null;
    this._activeNavNotice = null;
    this._activeNavCueId = null;
    this._lastKnownFile = null;
    this._bottlePushTimer = null;

    this.registerView(VIEW_TYPE_ECHO_BOTTLE, (leaf) => new EchoBottleView(leaf, this));

    this.addRibbonIcon("sparkles", "Toggle Echo Bottle", () => {
      this.toggleBottleView();
    });

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file) {
          this._lastKnownFile = file;
          this.schedulePassiveSend(file);
          this.pushContextToBottle(file);
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.schedulePassiveSend(null);
        this.pushContextToBottle(null);
        this.syncSidebarFooterClass();
      })
    );

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.syncSidebarFooterClass();
      })
    );

    this.registerEvent(
      this.app.workspace.on("editor-change", () => {
        this.scheduleBottleContextPush();
      })
    );

    this.registerDomEvent(document, "selectionchange", () => {
      this.scheduleBottleContextPush();
    });

    this.addCommand({
      id: "echo-toggle-bottle",
      name: "Echo: Toggle Bottle",
      callback: async () => {
        await this.toggleBottleView();
      },
    });

    this.addCommand({
      id: "echo-send-unified",
      name: "Echo: Send to Echo",
      callback: async () => {
        await this.openDropWithCommentModal();
      },
    });

    this.addCommand({
      id: "echo-walkie-talkie-ptt",
      name: "Echo: Walkie-Talkie PTT",
      callback: async () => {
        await this.toggleWalkieTalkiePtt();
      },
    });

    this.addCommand({
      id: "echo-toggle-accessory",
      name: "Echo: Toggle Accessory",
      callback: async () => {
        await this.toggleAccessoryPanel();
      },
    });

    this.addCommand({
      id: "echo-accessory-ambient",
      name: "Echo: Accessory → Ambient",
      callback: async () => {
        await this.openAccessoryTarget("accessory");
      },
    });

    this.addCommand({
      id: "echo-nudge-context",
      name: "Echo: Nudge Echo (Review Context Tray)",
      callback: async () => {
        await this.nudgeEchoContext();
      },
    });

    this.addCommand({
      id: "echo-accessory-gremlin",
      name: "Echo: Accessory → Gremlin",
      callback: async () => {
        await this.openAccessoryTarget("gremlin");
      },
    });

    this.addSettingTab(new EchoFocusSettingTab(this.app, this));
    this.ensureStyleElement();
    this.app.workspace.onLayoutReady(() => {
      this.syncSidebarFooterClass();
    });
    this.syncSidebarFooterClass();
    this.reconnectNavigationStream();
  }

  ensureStyleElement() {
    if (typeof document === "undefined") return;
    if (document.getElementById("echo-focus-sender-style")) return;
    const style = document.createElement("style");
    style.id = "echo-focus-sender-style";
    style.textContent = [
      "body.echo-hide-right-footer .workspace-drawer.mod-right .workspace-drawer-header,",
      "body.echo-hide-right-footer .workspace-split.mod-right-split .workspace-drawer-header,",
      "body.echo-hide-right-footer .workspace-drawer.mod-right .workspace-drawer-footer,",
      "body.echo-hide-right-footer .workspace-drawer.mod-right .status-bar,",
      "body.echo-hide-right-footer .workspace-split.mod-right-split .status-bar,",
      "body.echo-hide-right-footer .workspace-drawer.mod-right .mobile-toolbar {",
      "  display: none !important;",
      "}",
      "body.echo-hide-right-footer .workspace-drawer.mod-right .workspace-drawer-inner {",
      "  padding-bottom: 0 !important;",
      "  margin-bottom: 0 !important;",
      "}",
    ].join("\n");
    document.head.appendChild(style);
  }

  removeStyleElement() {
    if (typeof document === "undefined") return;
    document.body.classList.remove("echo-hide-right-footer");
    const el = document.getElementById("echo-focus-sender-style");
    if (el) el.remove();
  }

  isBottleVisibleInRightSidebar() {
    if (!this.app || !this.app.workspace) return false;
    const { workspace } = this.app;
    const rightSplit = workspace.rightSplit;
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (!leaves || !leaves.length) return false;
    for (const leaf of leaves) {
      if (!leaf || !leaf.view || !leaf.view.containerEl) continue;
      const el = leaf.view.containerEl;
      const inRightDrawer = Boolean(
        el.closest && el.closest(".workspace-drawer.mod-right, .workspace-split.mod-right-split")
      );
      const inRightRoot =
        Boolean(rightSplit && !rightSplit.collapsed) &&
        typeof leaf.getRoot === "function" &&
        leaf.getRoot() === rightSplit;
      if (!inRightDrawer && !inRightRoot) continue;
      let shown = false;
      if (typeof el.isShown === "function") {
        shown = el.isShown();
      } else if (el.offsetParent !== null && window.getComputedStyle(el).display !== "none") {
        shown = true;
      } else if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        shown = rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== "hidden";
      }
      if (shown) return true;
    }
    return false;
  }

  isBottleLeafOpen() {
    if (this.isBottleVisibleInRightSidebar()) return true;
    if (!this.app || !this.app.workspace) return false;
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (!leaves || !leaves.length) return false;
    for (const leaf of leaves) {
      const el = leaf && leaf.view && leaf.view.containerEl;
      if (!el) continue;
      if (typeof el.isShown === "function" && el.isShown()) return true;
      if (el.offsetParent !== null && window.getComputedStyle(el).display !== "none") return true;
    }
    return false;
  }

  showInfoNotice(msg, timeout) {
    if (this.isBottleLeafOpen()) return null;
    return new Notice(msg, timeout);
  }

  syncSidebarFooterClass() {
    if (typeof document === "undefined") return;
    this.ensureStyleElement();
    const shouldHide =
      Boolean(this.settings && this.settings.hideSidebarFooter) &&
      this.isBottleVisibleInRightSidebar();
    document.body.classList.toggle("echo-hide-right-footer", shouldHide);
    const leaves = this.app && this.app.workspace ? this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE) : [];
    const bottleOpen = this.isBottleLeafOpen();
    for (const leaf of leaves) {
      if (leaf && leaf.view && typeof leaf.view.setPaused === "function") {
        leaf.view.setPaused(!bottleOpen);
      }
    }
  }

  onunload() {
    if (this._debounceTimer !== null) {
      window.clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._bottlePushTimer !== null) {
      window.clearTimeout(this._bottlePushTimer);
      this._bottlePushTimer = null;
    }
    this.clearActiveNavNotice(null);
    this.closeNavigationStream();
    this.removeStyleElement();
  }

  async activateBottleView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE_ECHO_BOTTLE, active: true });
    }
    if (
      workspace.rightSplit &&
      workspace.rightSplit.collapsed &&
      typeof leaf.getRoot === "function" &&
      leaf.getRoot() === workspace.rightSplit &&
      typeof workspace.rightSplit.expand === "function"
    ) {
      workspace.rightSplit.expand();
    }
    workspace.revealLeaf(leaf);
    if (leaf.view && typeof leaf.view.setPaused === "function") {
      leaf.view.setPaused(false);
    }
    this.pushContextToBottle(null);
    this.syncSidebarFooterClass();
  }

  async toggleBottleView() {
    const { workspace } = this.app;
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (leaves && leaves.length && this.isBottleLeafOpen()) {
      const rightSplit = workspace.rightSplit;
      const inRightSplit =
        Boolean(rightSplit && typeof rightSplit.collapse === "function") &&
        leaves.every((leaf) => {
          const el = leaf && leaf.view && leaf.view.containerEl;
          const inRightRoot = typeof leaf.getRoot === "function" && leaf.getRoot() === rightSplit;
          const inRightDrawer = Boolean(
            el && el.closest && el.closest(".workspace-drawer.mod-right, .workspace-split.mod-right-split")
          );
          return inRightRoot || inRightDrawer;
        });
      if (inRightSplit) {
        for (const leaf of leaves) {
          if (leaf && leaf.view && typeof leaf.view.setPaused === "function") {
            leaf.view.setPaused(true);
          }
        }
        rightSplit.collapse();
        this.syncSidebarFooterClass();
        return;
      }
      for (const leaf of leaves) {
        leaf.detach();
      }
      this.syncSidebarFooterClass();
      return;
    }
    await this.activateBottleView();
  }

  reconnectBottleStreams() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    for (const leaf of leaves) {
      if (leaf && leaf.view && typeof leaf.view.reconnectBottleStream === "function") {
        leaf.view.reconnectBottleStream();
      }
    }
  }

  scheduleBottleContextPush() {
    if (this._bottlePushTimer !== null) return;
    this._bottlePushTimer = window.setTimeout(() => {
      this._bottlePushTimer = null;
      this.pushContextToBottle(null);
    }, 100);
  }

  buildBottleContextPayload(explicitFile = null) {
    const activeFile = explicitFile || this.app.workspace.getActiveFile();
    if (activeFile) {
      this._lastKnownFile = activeFile;
    }
    const file = activeFile || this._lastKnownFile;
    if (!file) return null;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    let cursorLine0 = 0;
    let linePct = 0.5;

    if (view && view.file && view.file.path === file.path && view.editor) {
      const cursor = view.editor.getCursor();
      if (cursor && typeof cursor.line === "number") {
        cursorLine0 = cursor.line;
        const totalLines = typeof view.editor.lineCount === "function" ? view.editor.lineCount() : 1;
        const denom = Math.max(1, totalLines - 1);
        linePct = Math.max(0, Math.min(1, cursor.line / denom));
      }
    }

    const lowerPath = (file.path || "").toLowerCase();
    const activeLeafType =
      this.app.workspace.activeLeaf && this.app.workspace.activeLeaf.view
        ? String(this.app.workspace.activeLeaf.view.getViewType() || "").toLowerCase()
        : "";
    const isExcalidraw =
      lowerPath.endsWith(".excalidraw.md") ||
      lowerPath.endsWith(".excalidraw") ||
      activeLeafType.includes("excalidraw");

    const heading = this.extractHeading(file, cursorLine0);
    return {
      type: "obsidian_context",
      file: file.path,
      heading: heading || null,
      line_pct: Number(linePct.toFixed(3)),
      is_excalidraw: isExcalidraw,
      bottle_side: "right",
    };
  }

  reloadBottleViews() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (!leaves || !leaves.length) {
      new Notice("Echo Bottle is not open");
      return;
    }
    for (const leaf of leaves) {
      if (leaf && leaf.view && typeof leaf.view.reloadIframe === "function") {
        leaf.view.reloadIframe();
      }
    }
  }

  async toggleAccessoryPanel() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
    if (!leaf) {
      await this.activateBottleView();
      leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
      if (leaf && leaf.view && typeof leaf.view.setAccessoryOpen === "function") {
        leaf.view.setAccessoryOpen(true, { pinned: true });
      }
      return;
    }
    workspace.revealLeaf(leaf);
    if (leaf.view && typeof leaf.view.toggleAccessoryPanel === "function") {
      leaf.view.toggleAccessoryPanel();
    }
  }

  async openAccessoryTarget(target) {
    const normalized = normalizeAccessoryTarget(target);
    if (this.settings.accessoryTarget !== normalized) {
      this.settings.accessoryTarget = normalized;
      await this.saveSettings();
    }
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
    if (!leaf) {
      await this.activateBottleView();
      leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
    } else {
      workspace.revealLeaf(leaf);
    }
    if (leaf && leaf.view && typeof leaf.view.openAccessoryTarget === "function") {
      leaf.view.openAccessoryTarget(normalized);
    }
  }

  async toggleWalkieTalkiePtt() {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return false;
    }
    try {
      const res = await requestUrl({
        url: `${base}/v2/voice/ptt`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          action: "toggle",
          source: "obsidian",
          device: this.getDeviceLabel(),
        }),
        throw: false,
      });
      const data = res && res.json ? res.json : {};
      if (res.status === 409 || data.error === "mic_unarmed") {
        new Notice("🎙️ Arm mic on iPad Voice Bridge / first");
        return false;
      }
      if (res.status >= 400) {
        throw new Error(data.detail || data.message || `HTTP ${res.status}`);
      }
      this.showInfoNotice(data.active ? "🎙️ Walkie-Talkie ON" : "🎙️ Walkie-Talkie OFF");
      return true;
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Walkie-Talkie PTT failed: ${detail}`);
      return false;
    }
  }

  resolveOneHopLinks(text, sourcePath) {
    const raw = String(text || "");
    if (!raw) return [];
    const linkRe = /!?\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
    const resolved = [];
    const seen = new Set();
    let match;
    while ((match = linkRe.exec(raw)) !== null) {
      const linkpath = (match[1] || "").trim();
      if (!linkpath) continue;
      const dest =
        this.app && this.app.metadataCache && typeof this.app.metadataCache.getFirstLinkpathDest === "function"
          ? this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath || "")
          : null;
      if (dest && dest.path && !seen.has(dest.path)) {
        seen.add(dest.path);
        resolved.push(dest.path);
        if (resolved.length >= 10) break;
      }
    }
    return resolved;
  }

  extractExcalidrawSelection(file) {
    try {
      const targetPath = file && file.path ? file.path : "";
      const leaves = [];
      if (this.app && this.app.workspace) {
        if (this.app.workspace.activeLeaf) leaves.push(this.app.workspace.activeLeaf);
        if (typeof this.app.workspace.getLeavesOfType === "function") {
          for (const lf of this.app.workspace.getLeavesOfType("excalidraw") || []) {
            if (lf && !leaves.includes(lf)) leaves.push(lf);
          }
        }
      }
      let exView = null;
      for (const lf of leaves) {
        const v = lf && lf.view ? lf.view : null;
        if (!v || typeof v.getViewType !== "function") continue;
        if (String(v.getViewType() || "").toLowerCase() !== "excalidraw") continue;
        if (!targetPath || (v.file && v.file.path === targetPath)) {
          exView = v;
          break;
        }
      }
      if (!exView) return null;

      const api =
        (typeof exView.getExcalidrawAPI === "function" ? exView.getExcalidrawAPI() : null) ||
        exView.excalidrawAPI ||
        (exView.excalidrawRef && exView.excalidrawRef.current) ||
        null;
      let allEls = [];
      let selectedEls = [];

      if (api && typeof api.getSceneElements === "function") {
        allEls = (api.getSceneElements() || []).filter((e) => e && !e.isDeleted);
      } else if (typeof exView.getViewElements === "function") {
        allEls = (exView.getViewElements() || []).filter((e) => e && !e.isDeleted);
      }

      if (api && typeof api.getAppState === "function") {
        const appState = api.getAppState() || {};
        const selMap = appState.selectedElementIds || {};
        const selIds = new Set(Object.keys(selMap).filter((k) => Boolean(selMap[k])));
        if (selIds.size > 0) {
          selectedEls = allEls.filter((e) => selIds.has(e.id));
        }
      }
      if (!selectedEls.length && typeof exView.getViewSelectedElements === "function") {
        selectedEls = (exView.getViewSelectedElements() || []).filter((e) => e && !e.isDeleted);
      }
      if (!selectedEls.length && typeof window !== "undefined" && window.ExcalidrawAutomate) {
        try {
          const ea = window.ExcalidrawAutomate;
          if (typeof ea.setView === "function") ea.setView(exView);
          if (!allEls.length && typeof ea.getViewElements === "function") {
            allEls = (ea.getViewElements() || []).filter((e) => e && !e.isDeleted);
          }
          if (typeof ea.getViewSelectedElements === "function") {
            selectedEls = (ea.getViewSelectedElements() || []).filter((e) => e && !e.isDeleted);
          }
        } catch (_) {
          // ignore EA fallback failures
        }
      }
      if (!selectedEls.length) return null;

      const byId = new Map();
      for (const e of allEls) {
        if (e && e.id) byId.set(e.id, e);
      }

      const resolveLabel = (el) => {
        if (!el) return "";
        if (el.type === "text" && el.text) {
          return String(el.text).replace(/\s+/g, " ").trim().slice(0, 80);
        }
        if (Array.isArray(el.boundElements)) {
          const parts = [];
          for (const b of el.boundElements) {
            if (b && b.type === "text" && b.id && byId.has(b.id)) {
              const t = byId.get(b.id);
              if (t && t.text) parts.push(String(t.text).replace(/\s+/g, " ").trim());
            }
          }
          if (parts.length) return parts.join(" ").slice(0, 80);
        }
        if (el.containerId && byId.has(el.containerId)) {
          return resolveLabel(byId.get(el.containerId));
        }
        return "";
      };

      const resolveRef = (el) => {
        if (!el) return null;
        if (el.customData && el.customData.echo_ref) return String(el.customData.echo_ref);
        if (el.containerId && byId.has(el.containerId)) {
          const parent = byId.get(el.containerId);
          if (parent && parent.customData && parent.customData.echo_ref) {
            return String(parent.customData.echo_ref);
          }
        }
        return null;
      };

      // Deduplicate bound text elements whose container rectangle is also selected
      const selectedIdSet = new Set(selectedEls.map((e) => e.id));
      const deduped = selectedEls.filter(
        (e) => !(e.type === "text" && e.containerId && selectedIdSet.has(e.containerId))
      );

      const items = [];
      const linkChunks = [];
      for (const el of deduped.slice(0, 16)) {
        const lbl = resolveLabel(el);
        const ref = resolveRef(el);
        if (el.link) linkChunks.push(String(el.link));
        if (el.text) linkChunks.push(String(el.text));
        if (el.type === "arrow" || el.type === "line") {
          const sId = el.startBinding && el.startBinding.elementId;
          const eId = el.endBinding && el.endBinding.elementId;
          const sEl = sId ? byId.get(sId) : null;
          const eEl = eId ? byId.get(eId) : null;
          const sName = (sEl && (resolveRef(sEl) || resolveLabel(sEl))) || "open";
          const eName = (eEl && (resolveRef(eEl) || resolveLabel(eEl))) || "open";
          items.push(`${el.type}(${sName} -> ${eName})`);
        } else if (el.type === "image") {
          const tag = el.link || el.fileId || el.id;
          items.push(`image(${String(tag).slice(0, 60)})`);
        } else if (el.type === "freedraw") {
          items.push(
            `freedraw(stroke=${el.strokeColor || "?"}, ${Math.round(el.x || 0)},${Math.round(el.y || 0)})`
          );
        } else {
          let desc = lbl ? `"${lbl}"` : `${el.type}#${String(el.id || "").slice(0, 8)}`;
          if (ref) desc += ` [ref: ${ref}]`;
          items.push(desc);
        }
      }
      if (!items.length) return null;
      const suffix = deduped.length > 16 ? ` (+${deduped.length - 16} more)` : "";
      return {
        summary: `[Excalidraw Selection (${deduped.length})]: ${items.join(" ; ")}${suffix}`,
        linkText: linkChunks.join("\n"),
      };
    } catch (_) {
      return null;
    }
  }

  async buildUnifiedDropPayload(comment = null) {
    const file = this.app.workspace.getActiveFile() || this._lastKnownFile;
    if (!file) return null;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    let line = null;
    let cursorLine0 = 0;
    let selection = null;
    let excalidrawLinkText = "";

    if (view && view.file && view.file.path === file.path && view.editor) {
      const cursor = view.editor.getCursor();
      if (cursor && typeof cursor.line === "number") {
        cursorLine0 = cursor.line;
        line = cursor.line + 1;
      }
      const rawSel = view.editor.getSelection() || "";
      const trimmedSel = rawSel.trim();
      if (trimmedSel) {
        selection = trimmedSel.slice(0, 4000);
      }
    } else {
      const exSel = this.extractExcalidrawSelection(file);
      if (exSel && exSel.summary) {
        selection = exSel.summary.slice(0, 4000);
        excalidrawLinkText = exSel.linkText || "";
      }
    }

    const heading = this.extractHeading(file, cursorLine0);
    let resolvedLinks = [];
    if (selection && !excalidrawLinkText && view && view.editor) {
      resolvedLinks = this.resolveOneHopLinks(selection, file.path);
    } else {
      let bodyText = excalidrawLinkText ? `${excalidrawLinkText}\n` : "";
      try {
        bodyText += await this.app.vault.cachedRead(file);
      } catch (_) {
        // ignore read errors
      }
      resolvedLinks = this.resolveOneHopLinks(bodyText, file.path);
    }

    const cleanComment = typeof comment === "string" ? comment.trim().slice(0, 2000) : "";
    const payload = {
      source: "obsidian",
      title: file.basename || file.name || file.path,
      path: file.path,
      heading: heading || null,
      line,
      resolved_links: resolvedLinks,
      comment: cleanComment || "",
      device: this.getDeviceLabel(),
      ts: new Date().toISOString(),
    };
    if (selection) {
      payload.selection = selection;
    }
    return payload;
  }

  async nudgeEchoContext({ comment = null } = {}) {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return false;
    }
    const cleanComment = typeof comment === "string" ? comment.trim().slice(0, 500) : null;
    try {
      const res = await requestUrl({
        url: `${base}/v2/context/nudge`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          comment: cleanComment || null,
          device: this.getDeviceLabel(),
        }),
        throw: true,
      });
      const data = res && res.json ? res.json : {};
      if (data.declined) {
        this.showInfoNotice(data.message || "Nothing new in Echo's context tray");
      } else {
        this.showInfoNotice(`Nudged Echo (${data.count ?? 0} tray item(s)) ⚡`);
        if (this.settings && this.settings.autoPeekAccessory) {
          const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
          if (leaves && leaves.length && leaves[0].view && typeof leaves[0].view.peekAccessory === "function") {
            leaves[0].view.peekAccessory(12000);
          }
        }
      }
      return true;
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Echo nudge failed: ${detail}`);
      return false;
    }
  }

  async dropContextToEcho({ comment = null, prebuiltPayload = null, nudge = false } = {}) {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return false;
    }
    const payload = prebuiltPayload || (await this.buildUnifiedDropPayload(comment));
    if (!payload) {
      new Notice("Echo Focus Sender: no active note open");
      return false;
    }
    payload.source = payload.source || "obsidian";
    if (typeof comment === "string" && comment.trim()) {
      payload.comment = comment.trim().slice(0, 2000);
    }
    this.pushContextToBottle(null);

    try {
      const res = await requestUrl({
        url: `${base}/v2/context/inbox`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify(payload),
        throw: true,
      });
      const data = res && res.json ? res.json : {};
      const counts = data.counts && typeof data.counts === "object" ? data.counts : {};
      const cnt = counts.total ?? 1;
      const linkNote =
        Array.isArray(payload.resolved_links) && payload.resolved_links.length
          ? ` · ${payload.resolved_links.length} link(s)`
          : "";
      if (nudge) {
        await this.nudgeEchoContext({ comment });
      } else {
        this.showInfoNotice(`Dropped to Echo tray (${cnt} pending${linkNote}) ✓`);
      }
      return true;
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Echo drop failed: ${detail}`);
      return false;
    }
  }

  async openDropWithCommentModal() {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return;
    }
    const payload = await this.buildUnifiedDropPayload(null);
    if (!payload) {
      new Notice("Echo Focus Sender: no active note open");
      return;
    }
    const modal = new EchoDropCommentModal(this.app, payload, async (commentText, shouldNudge = false) => {
      await this.dropContextToEcho({ comment: commentText, prebuiltPayload: payload, nudge: shouldNudge });
    });
    modal.open();
  }

  pushContextToBottle(explicitFile = null) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (!leaves || !leaves.length) return;
    const payload = this.buildBottleContextPayload(explicitFile);
    if (!payload) return;
    for (const leaf of leaves) {
      if (leaf && leaf.view && typeof leaf.view.postContext === "function") {
        leaf.view.postContext(payload);
      }
    }
  }

  clearActiveNavNotice(targetCueId = null) {
    if (
      targetCueId !== null &&
      targetCueId !== undefined &&
      this._activeNavCueId !== null &&
      Number(targetCueId) !== Number(this._activeNavCueId)
    ) {
      return false;
    }
    if (this._activeNavNotice) {
      try {
        this._activeNavNotice.hide();
      } catch (_) {
        // ignore hide errors
      }
      this._activeNavNotice = null;
    }
    this._activeNavCueId = null;
    return true;
  }

  async ackNavigationCue(cueId, action = "jumped") {
    if (cueId === null || cueId === undefined) return;
    const numCue = Number(cueId);
    if (!Number.isFinite(numCue) || numCue < 1) return;
    const base = this.getNormalizedBaseUrl();
    if (!base) return;
    try {
      await requestUrl({
        url: `${base}/v2/stage/ack`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          cue_id: numCue,
          device: this.getDeviceLabel(),
          action,
        }),
        throw: false,
      });
    } catch (_) {
      // fail open offline
    }
  }

  closeNavigationStream() {
    if (this._navRetryTimer !== null) {
      window.clearTimeout(this._navRetryTimer);
      this._navRetryTimer = null;
    }
    if (this._navSource) {
      try {
        this._navSource.close();
      } catch (_) {
        // ignore close errors
      }
      this._navSource = null;
    }
  }

  reconnectNavigationStream() {
    this.closeNavigationStream();
    if (!this.settings.receiveNavigationEnabled) return;
    if (typeof EventSource === "undefined") return;
    const base = this.getNormalizedBaseUrl();
    if (!base) return;

    const url = `${base}/v2/events?topics=navigate`;
    try {
      const es = new EventSource(url);
      this._navSource = es;
      const onNav = (ev) => {
        try {
          const data = JSON.parse(ev.data || "{}");
          if (!data || typeof data !== "object") return;
          if (data.type === "dismiss") {
            this.handleDismissCue(data);
          } else if (data.type === "navigate" || data.path) {
            this.handleNavigateCue(data);
          }
        } catch (_) {
          // ignore malformed payload
        }
      };
      const onDismiss = (ev) => {
        try {
          const data = JSON.parse(ev.data || "{}");
          if (data && typeof data === "object") {
            this.handleDismissCue(data);
          }
        } catch (_) {
          // ignore malformed payload
        }
      };
      es.addEventListener("navigate", onNav);
      es.addEventListener("dismiss", onDismiss);
      es.onmessage = onNav;
      es.onerror = () => {
        // EventSource auto-retries; if closed, schedule a gentle reconnect
        if (es.readyState === EventSource.CLOSED) {
          this.closeNavigationStream();
          this._navRetryTimer = window.setTimeout(() => {
            this.reconnectNavigationStream();
          }, 15000);
        }
      };
    } catch (_) {
      // fail open offline
    }
  }

  handleDismissCue(data) {
    if (!data) return;
    const cueId = data.cue_id ?? data.seq ?? null;
    if (cueId !== null && cueId !== undefined) {
      this.clearActiveNavNotice(cueId);
    } else {
      this.clearActiveNavNotice(null);
    }
  }

  handleNavigateCue(data) {
    if (!data || !data.path) return;
    const targetDevice = (data.device || "").trim().toLowerCase();
    const myDevice = ((this.settings.deviceLabel || "").trim() || inferDeviceLabel()).toLowerCase();
    if (targetDevice && targetDevice !== myDevice) return;

    const cueId = data.cue_id ?? data.seq ?? null;
    const linkTarget = data.target || data.path;
    const label = data.message || (data.heading ? `${data.path} → ${data.heading}` : data.path);

    // Single-slot replace: never stack multiple Navi Fairy notices
    this.clearActiveNavNotice(null);

    if (this.settings.autoJumpEnabled || data.mode === "auto") {
      this.app.workspace.openLinkText(linkTarget, "", false);
      this._activeNavNotice = new Notice(`Echo jumped to ${label}`, 4000);
      this._activeNavCueId = cueId;
      if (cueId !== null && cueId !== undefined) {
        this.ackNavigationCue(cueId, "jumped");
      }
      return;
    }

    // Polite 1-tap Notice toast (never yanks the page mid-typing)
    const frag = document.createDocumentFragment();
    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.gap = "6px";

    const textEl = document.createElement("span");
    textEl.textContent = `🧚 Hey! Listen! ${label}`;
    wrap.appendChild(textEl);

    const actionsRow = document.createElement("div");
    actionsRow.style.display = "flex";
    actionsRow.style.gap = "6px";
    actionsRow.style.alignItems = "center";

    const btn = document.createElement("button");
    btn.textContent = "Jump →";
    btn.style.cursor = "pointer";
    actionsRow.appendChild(btn);

    const dismissBtn = document.createElement("button");
    dismissBtn.textContent = "✕";
    dismissBtn.ariaLabel = "Dismiss cue";
    dismissBtn.style.cursor = "pointer";
    dismissBtn.style.opacity = "0.75";
    actionsRow.appendChild(dismissBtn);

    wrap.appendChild(actionsRow);
    frag.appendChild(wrap);

    const notice = new Notice(frag, 12000);
    this._activeNavNotice = notice;
    this._activeNavCueId = cueId;

    btn.addEventListener("click", () => {
      this.app.workspace.openLinkText(linkTarget, "", false);
      this.clearActiveNavNotice(null);
      if (cueId !== null && cueId !== undefined) {
        this.ackNavigationCue(cueId, "jumped");
      }
    });
    dismissBtn.addEventListener("click", () => {
      this.clearActiveNavNotice(null);
      if (cueId !== null && cueId !== undefined) {
        this.ackNavigationCue(cueId, "dismissed");
      }
    });
  }

  async loadSettings() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved || {});
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  getNormalizedBaseUrl() {
    return (this.settings.endpointUrl || "").trim().replace(/\/+$/, "");
  }

  getAuthHeaders() {
    const headers = { "Content-Type": "application/json" };
    const token = (this.settings.bearerToken || "").trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  getDeviceLabel() {
    const custom = (this.settings.deviceLabel || "").trim();
    return custom || inferDeviceLabel();
  }

  extractHeading(file, cursorLine0) {
    const cache = this.app.metadataCache.getFileCache(file);
    if (!cache || !Array.isArray(cache.headings) || !cache.headings.length) {
      return null;
    }
    let matched = null;
    for (const h of cache.headings) {
      const startLine = h && h.position && h.position.start ? h.position.start.line : 0;
      if (startLine <= cursorLine0) {
        matched = h.heading;
      } else {
        break;
      }
    }
    return matched || cache.headings[0].heading || null;
  }

  buildFocusPayload(explicitFile = null) {
    const file = explicitFile || this.app.workspace.getActiveFile();
    if (!file) return null;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    let line = null;
    let cursorLine0 = 0;
    let selectionPreview = null;

    if (view && view.file && view.file.path === file.path && view.editor) {
      const cursor = view.editor.getCursor();
      if (cursor && typeof cursor.line === "number") {
        cursorLine0 = cursor.line;
        line = cursor.line + 1;
      }
      const rawSel = view.editor.getSelection() || "";
      const trimmedSel = rawSel.trim();
      if (trimmedSel) {
        selectionPreview = trimmedSel.slice(0, 600);
      }
    } else {
      const exSel = this.extractExcalidrawSelection(file);
      if (exSel && exSel.summary) {
        selectionPreview = exSel.summary.slice(0, 600);
      }
    }

    const heading = this.extractHeading(file, cursorLine0);
    return {
      path: file.path,
      heading: heading || null,
      line,
      selection_preview: selectionPreview,
      device: this.getDeviceLabel(),
      ts: new Date().toISOString(),
    };
  }

  schedulePassiveSend(explicitFile = null) {
    if (!this.settings.passiveEnabled) return;
    if (this._debounceTimer !== null) {
      window.clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = window.setTimeout(() => {
      this._debounceTimer = null;
      this.sendActiveFocus({ manual: false, requireSelection: false, explicitFile });
    }, PASSIVE_DEBOUNCE_MS);
  }

  async sendActiveFocus({ manual = false, requireSelection = false, explicitFile = null, force = false } = {}) {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      if (manual) new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return false;
    }

    const payload = this.buildFocusPayload(explicitFile);
    if (!payload) {
      if (manual) new Notice("Echo Focus Sender: no active note open");
      return false;
    }

    if (requireSelection && !payload.selection_preview) {
      new Notice("Echo Focus Sender: select some text first");
      return false;
    }

    if (!manual && !force) {
      const passiveKey = `${payload.path}|${payload.heading || ""}`;
      const now = Date.now();
      if (passiveKey === this._lastPassiveKey && now - this._lastPassiveAt < PASSIVE_DEDUPE_MS) {
        return false;
      }
      this._lastPassiveKey = passiveKey;
      this._lastPassiveAt = now;
    }

    try {
      await requestUrl({
        url: `${base}/v2/context/focus`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify(payload),
        throw: true,
      });
      if (manual) {
        const msg = requireSelection
          ? `Sent selection from ${payload.path} to Echo`
          : `Sent focus (${payload.path}) to Echo`;
        this.showInfoNotice(msg);
      }
      return true;
    } catch (err) {
      if (manual) {
        const detail = err && err.message ? err.message : String(err);
        new Notice(`Echo Focus Sender failed: ${detail}`);
      }
      return false;
    }
  }
}

class EchoDropCommentModal extends Modal {
  constructor(app, payload, onSubmit) {
    super(app);
    this.payload = payload;
    this.onSubmit = onSubmit;
    this._submitted = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "Send to Echo · v1.3.0" });

    const meta = contentEl.createDiv();
    meta.style.fontSize = "12px";
    meta.style.opacity = "0.8";
    meta.style.marginBottom = "8px";
    const headPart = this.payload.heading ? ` → ${this.payload.heading}` : "";
    const selPart = this.payload.selection ? ` · selection (${this.payload.selection.length} chars)` : " · full file";
    const linksPart =
      Array.isArray(this.payload.resolved_links) && this.payload.resolved_links.length
        ? ` · ${this.payload.resolved_links.length} 1-hop link(s)`
        : "";
    meta.setText(`${this.payload.path}${headPart}${selPart}${linksPart}`);

    const inputEl = contentEl.createEl("input", {
      attr: {
        type: "text",
        placeholder: "Optional comment (Enter to send)...",
        autocomplete: "off",
      },
    });
    inputEl.style.width = "100%";
    inputEl.style.height = "32px";
    inputEl.style.padding = "0 10px";
    inputEl.style.marginBottom = "10px";
    inputEl.style.boxSizing = "border-box";

    const btnRow = contentEl.createDiv();
    btnRow.style.display = "flex";
    btnRow.style.justifyContent = "flex-end";
    btnRow.style.gap = "8px";

    const cancelBtn = btnRow.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());

    const nudgeBtn = btnRow.createEl("button", {
      text: "Drop & Nudge ⚡",
      attr: { type: "button", title: "Stage in Context Inbox and immediately summon Echo" },
    });

    const submitBtn = btnRow.createEl("button", {
      text: "Drop to Tray",
      cls: "mod-cta",
      attr: { type: "button" },
    });

    const submit = async (shouldNudge = false) => {
      if (this._submitted) return;
      this._submitted = true;
      const val = (inputEl.value || "").trim();
      this.close();
      await this.onSubmit(val || null, shouldNudge);
    };

    nudgeBtn.addEventListener("click", () => submit(true));
    submitBtn.addEventListener("click", () => submit(false));
    inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submit(Boolean(ev.metaKey || ev.ctrlKey));
      }
    });

    window.setTimeout(() => inputEl.focus(), 20);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class EchoFocusSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Echo Focus Sender · v1.3.0 (echo-d /v2)" });

    new Setting(containerEl)
      .setName("Endpoint URL")
      .setDesc("Base URL of echo-api-d (Tailscale Serve HTTPS or local loopback)")
      .addText((text) =>
        text
          .setPlaceholder("https://your-agent-host:8443")
          .setValue(this.plugin.settings.endpointUrl)
          .onChange(async (value) => {
            this.plugin.settings.endpointUrl = value.trim();
            await this.plugin.saveSettings();
            this.plugin.reconnectNavigationStream();
            this.plugin.reconnectBottleStreams();
          })
      );

    new Setting(containerEl)
      .setName("Bearer token")
      .setDesc("Optional scoped Bearer token for your echo-api-d instance")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Optional Bearer token")
          .setValue(this.plugin.settings.bearerToken)
          .onChange(async (value) => {
            this.plugin.settings.bearerToken = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Device label")
      .setDesc(`Override device label sent with focus events (auto: ${inferDeviceLabel()})`)
      .addText((text) =>
        text
          .setPlaceholder(inferDeviceLabel())
          .setValue(this.plugin.settings.deviceLabel)
          .onChange(async (value) => {
            this.plugin.settings.deviceLabel = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Passive focus tracking")
      .setDesc("Automatically send active note & heading to Echo ~1.5s after switching notes")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.passiveEnabled).onChange(async (value) => {
          this.plugin.settings.passiveEnabled = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Receive Echo navigation cues")
      .setDesc("Listen to /v2/events?topics=navigate so Echo can point you to a note or heading")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.receiveNavigationEnabled).onChange(async (value) => {
          this.plugin.settings.receiveNavigationEnabled = value;
          await this.plugin.saveSettings();
          this.plugin.reconnectNavigationStream();
        })
      );

    new Setting(containerEl)
      .setName("Auto-jump on Echo navigation")
      .setDesc("Jump immediately without showing a 1-tap Jump toast (off = polite toast)")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoJumpEnabled).onChange(async (value) => {
          this.plugin.settings.autoJumpEnabled = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Auto-peek accessory on inbound message (12s)")
      .setDesc("Automatically open the <accessory> panel for 12s on inbound messages (unless manually pinned)")
      .addToggle((toggle) =>
        toggle.setValue(Boolean(this.plugin.settings.autoPeekAccessory)).onChange(async (value) => {
          this.plugin.settings.autoPeekAccessory = value;
          await this.plugin.saveSettings();
          this.plugin.reconnectBottleStreams();
        })
      );

    new Setting(containerEl)
      .setName("Hide Obsidian right-sidebar footer while Echo is active")
      .setDesc("Reclaim vertical space in the mobile right sidebar by hiding its bottom word-count/sync bar while Echo Bottle is visible")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.hideSidebarFooter !== false).onChange(async (value) => {
          this.plugin.settings.hideSidebarFooter = value;
          await this.plugin.saveSettings();
          this.plugin.syncSidebarFooterClass();
        })
      );

    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Ping GET /v2/health using Obsidian's CORS-free requestUrl")
      .addButton((btn) =>
        btn.setButtonText("Test /v2/health").onClick(async () => {
          const base = this.plugin.getNormalizedBaseUrl();
          if (!base) {
            new Notice("Set Endpoint URL first");
            return;
          }
          try {
            const res = await requestUrl({
              url: `${base}/v2/health`,
              method: "GET",
              headers: this.plugin.getAuthHeaders(),
              throw: true,
            });
            const data = res.json || {};
            new Notice(`Echo API OK (v${data.version || "?"}, seq ${data.event_seq ?? 0})`);
          } catch (err) {
            const detail = err && err.message ? err.message : String(err);
            new Notice(`Health check failed: ${detail}`);
          }
        })
      );
  }
}

module.exports = EchoFocusSenderPlugin;
