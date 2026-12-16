/* eslint-disable no-undef */
"use strict";

const {
  ItemView,
  MarkdownView,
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
};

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
    this.iframeEl = null;
  }

  getViewType() {
    return VIEW_TYPE_ECHO_BOTTLE;
  }

  getDisplayText() {
    return "Echo Bottle";
  }

  getIcon() {
    return "sparkles";
  }

  buildIframeUrl() {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return "";
    return `${base}/jar?embed=1&bottle_side=right`;
  }

  reloadIframe() {
    if (!this.iframeEl) return;
    const url = this.buildIframeUrl();
    if (!url) return;
    const sep = url.includes("?") ? "&" : "?";
    this.iframeEl.src = `${url}${sep}_r=${Date.now()}`;
  }

  postContext(payload) {
    if (!this.iframeEl || !this.iframeEl.contentWindow || !payload) return;
    try {
      this.iframeEl.contentWindow.postMessage(payload, "*");
    } catch (_) {
      // ignore cross-origin / detached iframe errors
    }
  }

  async triggerBoop() {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Bottle: configure Endpoint URL in settings");
      return;
    }
    try {
      await requestUrl({
        url: `${base}/v1/input/pencil`,
        method: "POST",
        headers: this.plugin.getAuthHeaders(),
        body: JSON.stringify({
          action: "boop",
          device: this.plugin.getDeviceLabel(),
          pressure: 0.9,
        }),
        throw: false,
      });
    } catch (_) {
      // fail open offline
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
    container.style.background = "#0b1016";

    const toolbar = container.createDiv({ cls: "echo-bottle-toolbar" });
    toolbar.style.height = "28px";
    toolbar.style.minHeight = "28px";
    toolbar.style.display = "flex";
    toolbar.style.alignItems = "center";
    toolbar.style.justifyContent = "space-between";
    toolbar.style.padding = "0 8px";
    toolbar.style.gap = "6px";
    toolbar.style.background = "#0f151e";
    toolbar.style.borderBottom = "1px solid rgba(255, 255, 255, 0.08)";
    toolbar.style.flexShrink = "0";

    const titleEl = toolbar.createSpan({ text: "Echo Bottle" });
    titleEl.style.fontSize = "11px";
    titleEl.style.fontWeight = "600";
    titleEl.style.color = "#cbd5e1";
    titleEl.style.letterSpacing = "0.02em";
    titleEl.style.whiteSpace = "nowrap";
    titleEl.style.overflow = "hidden";
    titleEl.style.textOverflow = "ellipsis";

    const actions = toolbar.createDiv({ cls: "echo-bottle-actions" });
    actions.style.display = "flex";
    actions.style.alignItems = "center";
    actions.style.gap = "4px";
    actions.style.flexShrink = "0";

    const makePill = (label, title, onClick) => {
      const btn = actions.createEl("button", { text: label, attr: { type: "button", title } });
      btn.style.height = "20px";
      btn.style.padding = "0 7px";
      btn.style.fontSize = "10px";
      btn.style.lineHeight = "18px";
      btn.style.borderRadius = "999px";
      btn.style.border = "1px solid rgba(255, 255, 255, 0.16)";
      btn.style.background = "rgba(255, 255, 255, 0.06)";
      btn.style.color = "#e2e8f0";
      btn.style.cursor = "pointer";
      btn.style.boxShadow = "none";
      btn.addEventListener("click", onClick);
      return btn;
    };

    makePill("📍 Sync", "Push active note & selection to Echo", async () => {
      this.plugin.pushContextToBottle(null);
      await this.plugin.sendActiveFocus({ manual: true, requireSelection: false });
    });

    makePill("🩷 Boop", "Boop Echo in the Bottle", async () => {
      await this.triggerBoop();
    });

    makePill("↻", "Reload Echo Bottle", () => {
      this.reloadIframe();
    });

    const iframeUrl = this.buildIframeUrl();
    if (!iframeUrl) {
      const empty = container.createDiv({
        text: "Set Endpoint URL in Echo Focus Sender settings, then tap ↻.",
      });
      empty.style.padding = "16px";
      empty.style.fontSize = "12px";
      empty.style.color = "#94a3b8";
      this.iframeEl = null;
      return;
    }

    const iframe = container.createEl("iframe", {
      attr: {
        src: iframeUrl,
        allow: "autoplay",
      },
    });
    iframe.style.border = "none";
    iframe.style.width = "100%";
    iframe.style.flex = "1";
    iframe.style.minHeight = "0";
    iframe.style.background = "#0b1016";
    iframe.style.display = "block";
    iframe.addEventListener("load", () => {
      this.plugin.pushContextToBottle(null);
    });
    this.iframeEl = iframe;
  }

  async onClose() {
    this.iframeEl = null;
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

    this.addRibbonIcon("sparkles", "Open Echo Bottle", () => {
      this.activateBottleView();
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
      id: "open-echo-bottle",
      name: "Open Echo Bottle (Sidebar)",
      callback: async () => {
        await this.activateBottleView();
      },
    });

    this.addCommand({
      id: "send-active-note",
      name: "Send active note to Echo",
      callback: async () => {
        await this.sendActiveFocus({ manual: true, requireSelection: false });
      },
    });

    this.addCommand({
      id: "send-selection",
      name: "Send selection to Echo",
      callback: async () => {
        await this.sendActiveFocus({ manual: true, requireSelection: true });
      },
    });

    this.addSettingTab(new EchoFocusSettingTab(this.app, this));
    this.reconnectNavigationStream();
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
  }

  async activateBottleView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE)[0] || null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE_ECHO_BOTTLE, active: true });
    }
    workspace.revealLeaf(leaf);
    this.pushContextToBottle(null);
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
        url: `${base}/v1/stage/ack`,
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

    const url = `${base}/v1/events?topics=navigate`;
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

  async sendActiveFocus({ manual = false, requireSelection = false, explicitFile = null } = {}) {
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

    if (!manual) {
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
        url: `${base}/v1/context/obsidian/focus`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify(payload),
        throw: true,
      });
      if (manual) {
        const msg = requireSelection
          ? `Sent selection from ${payload.path} to Echo`
          : `Sent focus (${payload.path}) to Echo`;
        new Notice(msg);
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

class EchoFocusSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Echo Focus Sender" });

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
      .setDesc("Listen to /v1/events?topics=navigate so Echo can point you to a note or heading")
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
      .setName("Test connection")
      .setDesc("Ping GET /v1/health using Obsidian's CORS-free requestUrl")
      .addButton((btn) =>
        btn.setButtonText("Test /v1/health").onClick(async () => {
          const base = this.plugin.getNormalizedBaseUrl();
          if (!base) {
            new Notice("Set Endpoint URL first");
            return;
          }
          try {
            const res = await requestUrl({
              url: `${base}/v1/health`,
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
