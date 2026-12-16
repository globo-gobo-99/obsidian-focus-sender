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
const VIEW_TYPE_ECHO_TERMINAL = "echo-terminal-view";

const DEFAULT_SETTINGS = {
  endpointUrl: "http://127.0.0.1:8765",
  bearerToken: "",
  deviceLabel: "",
  passiveEnabled: true,
  receiveNavigationEnabled: true,
  autoJumpEnabled: false,
  bottleAudio: false,
  autoPeekAccessory: false,
  accessoryHeight: 112,
  accessoryTarget: "accessory",
  hideSidebarFooter: true,
};

const ALLOWED_ACCESSORY_TARGETS = new Set(["accessory", "moku", "gremlin", "shell"]);

function normalizeAccessoryTarget(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return ALLOWED_ACCESSORY_TARGETS.has(normalized) ? normalized : "accessory";
}

function clampAccessoryHeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 112;
  return Math.max(78, Math.min(340, Math.round(n)));
}

function createSilentWavUrl() {
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 second
  const buffer = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples, true);
  new Uint8Array(buffer, 44).fill(128);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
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
    this.audioCtx = null;
    this.fallbackAudioEl = null;
    this._silentKeepAliveEl = null;
    this._silentWavUrl = null;
    this._currentSourceNode = null;
    this._lastAudioUrl = null;
    this.audioBtnEl = null;
    this.replayBtnEl = null;
    this.accessoryBtnEl = null;
    this.replyStripEl = null;
    this.inputEl = null;
    this.audioEnabled = false;
    this._pendingWakeAudio = false;
    this.audioQueue = [];
    this.audioPlaying = false;
    this.leaseHolderClientId = null;
    this.leaseHolderSurface = null;
    this._streamSource = null;
    this._streamRetryTimer = null;
    this._onWindowMessage = null;
    this._onVisibilityChange = null;
    this._seenAudioUrls = new Set();
    this._lastReplyText = "";
    this.clientId = `obsidian-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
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
        text: "Set Endpoint URL in Echo Focus Sender settings, then run Echo: Reload Echo Bottle.",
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

  setReplyStatus(_text, _isMuted = false) {
    // v0.9.6: middle HTML reply strip permanently removed; keep method as no-op
    // so SSE/audio playback and paused handlers stay 100% intact.
    if (this.replyStripEl) {
      this.replyStripEl.textContent = "";
      this.replyStripEl.style.display = "none";
    }
  }

  cleanDisplayText(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw
      .replace(/\[(?:stage|emotion|mood|sfx|voice|cue|emote):[^\]]*\]/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  canPlayHere() {
    if (!this.audioEnabled) return false;
    if (this.leaseHolderClientId && this.leaseHolderClientId !== this.clientId) {
      return false;
    }
    return true;
  }

  updateAudioButtonUI() {
    if (!this.audioBtnEl) return;
    const yieldedToOther = Boolean(
      this.leaseHolderClientId && this.leaseHolderClientId !== this.clientId
    );
    const holderName =
      this.leaseHolderSurface === "voice_bridge" ? "Safari" : "Another device";

    if (yieldedToOther) {
      this.audioBtnEl.textContent = "🔇";
      this.audioBtnEl.title = `Audio: ${holderName} (tap to claim here)`;
      this.audioBtnEl.style.borderColor = "rgba(255, 209, 102, 0.45)";
      this.audioBtnEl.style.background = "rgba(255, 209, 102, 0.10)";
      this.audioBtnEl.style.color = "#ffd166";
    } else if (this.audioPlaying && this.audioEnabled) {
      this.audioBtnEl.textContent = "🔊";
      this.audioBtnEl.title = "Audio: Here · speaking (tap to mute)";
      this.audioBtnEl.style.borderColor = "rgba(92, 225, 230, 0.72)";
      this.audioBtnEl.style.background = "rgba(92, 225, 230, 0.20)";
      this.audioBtnEl.style.color = "#5ce1e6";
    } else if (this.audioEnabled) {
      this.audioBtnEl.textContent = "🔊";
      this.audioBtnEl.title = "Audio: Here (tap to mute)";
      this.audioBtnEl.style.borderColor = "rgba(163, 255, 71, 0.55)";
      this.audioBtnEl.style.background = "rgba(163, 255, 71, 0.14)";
      this.audioBtnEl.style.color = "#a3ff47";
    } else {
      this.audioBtnEl.textContent = "🔇";
      this.audioBtnEl.title = "Audio: Off (tap to claim here)";
      this.audioBtnEl.style.borderColor = "rgba(255, 255, 255, 0.14)";
      this.audioBtnEl.style.background = "rgba(255, 255, 255, 0.05)";
      this.audioBtnEl.style.color = "#94a3b8";
    }
  }

  startKeepAliveSync() {
    try {
      if (!this._silentKeepAliveEl) {
        this._silentWavUrl = createSilentWavUrl();
        const el = new Audio(this._silentWavUrl);
        el.loop = true;
        el.playsInline = true;
        el.setAttribute("playsinline", "");
        el.volume = 0.001;
        this._silentKeepAliveEl = el;
      }
      const p = this._silentKeepAliveEl.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (_) {
      // ignore keep-alive errors
    }
    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      try {
        if (typeof MediaMetadata !== "undefined") {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: "Echo · Echos Chamber",
            artist: "Echo",
          });
        }
        navigator.mediaSession.playbackState = "playing";
      } catch (_) {
        // ignore MediaSession errors
      }
    }
  }

  stopKeepAlive() {
    if (this._silentKeepAliveEl) {
      try {
        this._silentKeepAliveEl.pause();
      } catch (_) {
        // ignore pause errors
      }
    }
    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      try {
        navigator.mediaSession.playbackState = "paused";
      } catch (_) {
        // ignore MediaSession errors
      }
    }
  }

  armAudioSync({ chime = true, forceClaim = true } = {}) {
    this.audioEnabled = true;
    this._pendingWakeAudio = false;
    this.leaseHolderClientId = this.clientId;
    this.leaseHolderSurface = "obsidian";
    this.updateAudioButtonUI();
    this.ensureAudioContextSync();
    this.unlockFallbackAudioSync();
    this.startKeepAliveSync();
    if (chime) {
      this.playUnlockChime();
    }
    if (!this.plugin.settings.bottleAudio) {
      this.plugin.settings.bottleAudio = true;
      this.plugin.saveSettings().catch(() => {});
    }
    this.postAudioLease({ claim: true, forceClaim: Boolean(forceClaim), playing: false, muted: false });
    this.reconnectBottleStream();
    if (this._lastReplyText) {
      this.setReplyStatus(this._lastReplyText, false);
    }
  }

  updateReplayButtonUI() {
    this.updateAudioButtonUI();
    if (!this.replayBtnEl) return;
    if (this.audioPlaying) {
      this.replayBtnEl.style.display = "inline-flex";
      this.replayBtnEl.textContent = "⏸";
      this.replayBtnEl.title = "Pause Echo audio";
      this.replayBtnEl.style.borderColor = "rgba(255, 79, 163, 0.55)";
      this.replayBtnEl.style.background = "rgba(255, 79, 163, 0.14)";
      this.replayBtnEl.style.color = "#ff4fa3";
    } else {
      this.replayBtnEl.style.display = "none";
    }
  }

  async syncAudioLeaseFromServer() {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return;
    try {
      const res = await requestUrl({
        url: `${base}/v1/voice/audio-lease`,
        method: "GET",
        headers: this.plugin.getAuthHeaders(),
        throw: false,
      });
      const data = res && res.json ? res.json : null;
      if (data && data.ok) {
        this.leaseHolderClientId = data.client_id || null;
        this.leaseHolderSurface = data.surface || null;
        if (this.leaseHolderClientId && this.leaseHolderClientId !== this.clientId && this.audioPlaying) {
          this.stopAndClearAudio();
          this.stopKeepAlive();
        }
        this.updateAudioButtonUI();
      }
    } catch (_) {
      // fail open offline
    }
  }

  async postAudioLease({
    claim = false,
    forceClaim = false,
    release = false,
    playing = false,
    muted = false,
  } = {}) {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return null;
    try {
      const foreground =
        typeof document === "undefined" ? true : document.visibilityState !== "hidden";
      const res = await requestUrl({
        url: `${base}/v1/voice/audio-lease`,
        method: "POST",
        headers: this.plugin.getAuthHeaders(),
        body: JSON.stringify({
          client_id: this.clientId,
          device: `Obsidian-${this.plugin.getDeviceLabel()}`,
          surface: "obsidian",
          foreground,
          claim: Boolean(claim),
          force_claim: Boolean(forceClaim),
          release: Boolean(release),
          playing: Boolean(playing),
          muted: Boolean(muted),
          queue_len: this.audioQueue.length,
        }),
        throw: false,
      });
      const data = res && res.json ? res.json : null;
      if (data && data.ok) {
        this.leaseHolderClientId = data.client_id || null;
        this.leaseHolderSurface = data.surface || null;
        if (data.granted === false && (claim || forceClaim || playing)) {
          this.stopAndClearAudio();
          this.stopKeepAlive();
        }
        this.updateAudioButtonUI();
      }
      return data;
    } catch (_) {
      // fail open offline
      return null;
    }
  }

  ensureAudioContextSync() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new Ctx();
    }
    if (this.audioCtx.state === "suspended") {
      try {
        this.audioCtx.resume();
      } catch (_) {
        // ignore sync resume errors
      }
    }
    return this.audioCtx;
  }

  unlockFallbackAudioSync() {
    if (!this.fallbackAudioEl) return;
    try {
      this.fallbackAudioEl.src =
        "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
      const p = this.fallbackAudioEl.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          this.fallbackAudioEl.pause();
          this.fallbackAudioEl.currentTime = 0;
        }).catch(() => {});
      }
    } catch (_) {
      // ignore fallback unlock errors
    }
  }

  playUnlockChime() {
    const ctx = this.ensureAudioContextSync();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const playTone = (freq, startAt, dur) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, startAt);
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.linearRampToValueAtTime(0.18, startAt + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(startAt + dur + 0.01);
      };
      playTone(523.25, now, 0.07);
      playTone(659.25, now + 0.075, 0.07);
    } catch (_) {
      // ignore chime errors
    }
  }

  stopAndClearAudio() {
    this.audioQueue.length = 0;
    this.audioPlaying = false;
    if (this._currentSourceNode) {
      try {
        this._currentSourceNode.onended = null;
        this._currentSourceNode.stop();
      } catch (_) {
        // ignore stop errors
      }
      try {
        this._currentSourceNode.disconnect();
      } catch (_) {
        // ignore disconnect errors
      }
      this._currentSourceNode = null;
    }
    if (this.fallbackAudioEl) {
      try {
        this.fallbackAudioEl.onended = null;
        this.fallbackAudioEl.onerror = null;
        this.fallbackAudioEl.pause();
        this.fallbackAudioEl.removeAttribute("src");
        this.fallbackAudioEl.load();
      } catch (_) {
        // ignore fallback stop errors
      }
    }
    this.updateReplayButtonUI();
  }

  pauseCurrentAudio() {
    this.stopAndClearAudio();
    this.postAudioLease({ claim: false, playing: false, muted: !this.audioEnabled });
    this.setReplyStatus("⏸ Paused", true);
  }

  togglePlayPauseOrReplay() {
    if (this.audioPlaying) {
      this.pauseCurrentAudio();
    } else {
      this.replayLastAudio();
    }
  }

  async toggleAudio() {
    const yieldedToOther = Boolean(
      this.leaseHolderClientId && this.leaseHolderClientId !== this.clientId
    );
    if (!this.audioEnabled || yieldedToOther) {
      // Explicit tap on Obsidian's speaker button force-claims the audio lease!
      this.armAudioSync({ chime: true, forceClaim: true });
    } else {
      this.audioEnabled = false;
      this._pendingWakeAudio = false;
      this.stopAndClearAudio();
      this.stopKeepAlive();
      if (this.plugin.settings.bottleAudio) {
        this.plugin.settings.bottleAudio = false;
        await this.plugin.saveSettings();
      }
      await this.postAudioLease({ release: true, claim: false, playing: false, muted: true });
      this.updateAudioButtonUI();
      this.setReplyStatus(this._lastReplyText || "", false);
    }
  }

  playViaFallbackAudio(url) {
    if (!this.fallbackAudioEl || !this.canPlayHere()) {
      this.audioPlaying = false;
      this.setReplyStatus("⚠️ Tap ▶ to play", true);
      return;
    }
    const el = this.fallbackAudioEl;
    el.onended = () => {
      el.onended = null;
      el.onerror = null;
      this.audioPlaying = false;
      this.playNextAudio();
    };
    el.onerror = () => {
      el.onended = null;
      el.onerror = null;
      this.audioPlaying = false;
      this.setReplyStatus("⚠️ Tap ▶ to play", true);
      if (this.audioQueue.length > 0 && this.canPlayHere()) {
        this.playNextAudio();
      } else {
        this.postAudioLease({ claim: false, playing: false, muted: false });
      }
    };
    try {
      el.src = url;
      const p = el.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          el.onended = null;
          el.onerror = null;
          this.audioPlaying = false;
          this.setReplyStatus("⚠️ Tap ▶ to play", true);
          this.postAudioLease({ claim: false, playing: false, muted: false });
        });
      }
    } catch (_) {
      this.audioPlaying = false;
      this.setReplyStatus("⚠️ Tap ▶ to play", true);
      this.postAudioLease({ claim: false, playing: false, muted: false });
    }
  }

  async replayLastAudio() {
    if (!this._lastAudioUrl) {
      new Notice("Echo Bottle: no audio clip to replay yet");
      return;
    }
    this.ensureAudioContextSync();
    this.unlockFallbackAudioSync();
    if (!this.audioEnabled || !this.canPlayHere()) {
      this.audioEnabled = true;
      this.leaseHolderClientId = this.clientId;
      this.leaseHolderSurface = "obsidian";
      this.updateAudioButtonUI();
      await this.postAudioLease({ claim: true, forceClaim: true, playing: false, muted: false });
    }
    if (!this.canPlayHere()) return;
    const url = this._lastAudioUrl;
    this.stopAndClearAudio();
    this._seenAudioUrls.delete(url);
    this.audioQueue.push(url);
    this.playNextAudio();
  }

  enqueueAudioUrl(relOrAbsUrl) {
    if (!relOrAbsUrl || typeof relOrAbsUrl !== "string") return;
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return;
    const fullUrl = /^https?:\/\//i.test(relOrAbsUrl)
      ? relOrAbsUrl
      : `${base}${relOrAbsUrl.startsWith("/") ? "" : "/"}${relOrAbsUrl}`;
    this._lastAudioUrl = fullUrl;
    this.updateReplayButtonUI();
    if (!this.canPlayHere()) return;
    if (this._seenAudioUrls.has(fullUrl)) return;
    this._seenAudioUrls.add(fullUrl);
    if (this._seenAudioUrls.size > 40) {
      const first = this._seenAudioUrls.values().next().value;
      if (first) this._seenAudioUrls.delete(first);
    }
    this.audioQueue.push(fullUrl);
    if (!this.audioPlaying) {
      this.playNextAudio();
    }
  }

  async playNextAudio() {
    if (!this.canPlayHere()) {
      this.audioPlaying = false;
      return;
    }
    const nextUrl = this.audioQueue.shift();
    if (!nextUrl) {
      this.audioPlaying = false;
      this.updateReplayButtonUI();
      this.postAudioLease({ claim: false, playing: false, muted: false });
      if (this._lastReplyText) {
        this.setReplyStatus(this._lastReplyText, false);
      } else {
        this.setReplyStatus("", false);
      }
      return;
    }
    this.audioPlaying = true;
    this._lastAudioUrl = nextUrl;
    this.updateReplayButtonUI();
    this.postAudioLease({ claim: false, playing: true, muted: false });
    this.setReplyStatus("🔊 Playing…", false);

    try {
      const ctx = this.ensureAudioContextSync();
      if (!ctx) {
        this.playViaFallbackAudio(nextUrl);
        return;
      }
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      if (ctx.state !== "running") {
        this.playViaFallbackAudio(nextUrl);
        return;
      }
      const fetchOpts = {};
      const token = (this.plugin.settings.bearerToken || "").trim();
      if (token) {
        fetchOpts.headers = { Authorization: `Bearer ${token}` };
      }
      const resp = await fetch(nextUrl, fetchOpts);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const arrBuf = await resp.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(arrBuf.slice(0));
      if (!this.audioEnabled) {
        this.audioPlaying = false;
        return;
      }
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);
      this._currentSourceNode = src;
      src.onended = () => {
        if (this._currentSourceNode === src) {
          this._currentSourceNode = null;
        }
        this.audioPlaying = false;
        this.playNextAudio();
      };
      src.start(0);
    } catch (_) {
      this._currentSourceNode = null;
      this.playViaFallbackAudio(nextUrl);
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
    if (typeof EventSource === "undefined") return;
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return;

    const url = `${base}/v1/events?topics=voice,stage,inbound_msg`;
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
    const type = msg.type;
    if (type === "inbound_msg") {
      if (this.plugin && this.plugin.settings && this.plugin.settings.autoPeekAccessory) {
        const ttlS = typeof msg.ttl_s === "number" && msg.ttl_s > 0 ? msg.ttl_s : 12;
        this.peekAccessory(Math.round(ttlS * 1000));
      }
      return;
    }
    if (type === "state") {
      if (msg.state === "thinking") {
        const thought = msg.thought ? `💭 ${msg.thought}` : "💭 Thinking…";
        this.setReplyStatus(thought, true);
      } else if ((msg.state === "ready" || msg.state === "idle") && this._lastReplyText) {
        this.setReplyStatus(this._lastReplyText, false);
      }
      return;
    }
    if (type === "reply") {
      const text = this.cleanDisplayText(msg.spoken_text || msg.text || "");
      if (text) {
        this._lastReplyText = text;
        this.setReplyStatus(text, false);
      }
      if (msg.audio_url && !msg.muted) {
        this.enqueueAudioUrl(msg.audio_url);
      }
      return;
    }
    if (type === "replay") {
      const text = this.cleanDisplayText(msg.text || "");
      if (text) {
        this._lastReplyText = text;
        this.setReplyStatus(text, false);
      }
      if (msg.audio_url) {
        const base = this.plugin.getNormalizedBaseUrl();
        const fullUrl = /^https?:\/\//i.test(msg.audio_url)
          ? msg.audio_url
          : `${base}${msg.audio_url.startsWith("/") ? "" : "/"}${msg.audio_url}`;
        this._seenAudioUrls.delete(fullUrl);
        this.enqueueAudioUrl(msg.audio_url);
      }
      return;
    }
    if (type === "replay_queue" && this.canPlayHere() && Array.isArray(msg.urls)) {
      for (const u of msg.urls) {
        this.enqueueAudioUrl(u);
      }
      return;
    }
    if (type === "audio_lease") {
      this.leaseHolderClientId = msg.client_id || null;
      this.leaseHolderSurface = msg.surface || null;
      if (this.leaseHolderClientId && this.leaseHolderClientId !== this.clientId) {
        this.stopAndClearAudio();
        this.stopKeepAlive();
      }
      this.updateAudioButtonUI();
      return;
    }
    if (type === "playback_control" && msg.action === "toggle_pause" && this.audioCtx) {
      if (this.audioCtx.state === "running") {
        this.audioCtx.suspend().catch(() => {});
      } else if (this.audioEnabled && this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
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

    this.setReplyStatus("Sent ✓ — waiting for Echo…", true);
    if (this.plugin && this.plugin.settings && this.plugin.settings.autoPeekAccessory) {
      this.peekAccessory(12000);
    }
    try {
      await requestUrl({
        url: `${base}/api/send`,
        method: "POST",
        headers: this.plugin.getAuthHeaders(),
        body: JSON.stringify({
          text: outbound,
          device: this.plugin.getDeviceLabel(),
        }),
        throw: true,
      });
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      this.setReplyStatus(`Send failed: ${detail}`, true);
      new Notice(`Echo send failed: ${detail}`);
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

    // Only resume an already-enabled & lease-owning AudioContext on gesture (never auto-claim on random taps!)
    const resumeOnGesture = () => {
      if (!this.canPlayHere()) return;
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        try {
          this.audioCtx.resume();
        } catch (_) {
          // ignore resume errors
        }
      }
      if (this._silentKeepAliveEl && this._silentKeepAliveEl.paused) {
        this.startKeepAliveSync();
      }
    };
    container.addEventListener("pointerdown", resumeOnGesture, { capture: true, passive: true });
    container.addEventListener("click", resumeOnGesture, { capture: true, passive: true });

    // Release audio lease immediately when Obsidian goes to background so Safari cleanly owns audio
    this._onVisibilityChange = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") {
        if (this.audioEnabled || this.leaseHolderClientId === this.clientId) {
          this.stopAndClearAudio();
          this.stopKeepAlive();
          this.postAudioLease({ release: true, claim: false, playing: false, muted: true });
        }
      } else {
        this.syncAudioLeaseFromServer();
      }
    };
    document.addEventListener("visibilitychange", this._onVisibilityChange);

    // Hidden unlocked <audio playsinline> fallback element for WKWebView
    const fbAudio = container.createEl("audio", { attr: { preload: "auto", playsinline: "true" } });
    fbAudio.style.display = "none";
    this.fallbackAudioEl = fbAudio;

    // 1. Whisper-thin minimalist 2-icon control strip (Obsidian's native header already titles the view)
    const toolbar = container.createDiv({ cls: "echo-bottle-toolbar" });
    toolbar.style.height = "24px";
    toolbar.style.minHeight = "24px";
    toolbar.style.display = "flex";
    toolbar.style.alignItems = "center";
    toolbar.style.justifyContent = "flex-end";
    toolbar.style.padding = "0 6px";
    toolbar.style.gap = "4px";
    toolbar.style.background = "#0b1016";
    toolbar.style.borderBottom = "1px solid rgba(255, 255, 255, 0.05)";
    toolbar.style.flexShrink = "0";

    const makeIconBtn = (label, title, onClick) => {
      const btn = toolbar.createEl("button", { text: label, attr: { type: "button", title } });
      btn.style.height = "19px";
      btn.style.minWidth = "24px";
      btn.style.padding = "0 6px";
      btn.style.display = "inline-flex";
      btn.style.alignItems = "center";
      btn.style.justifyContent = "center";
      btn.style.fontSize = "11px";
      btn.style.lineHeight = "1";
      btn.style.borderRadius = "999px";
      btn.style.border = "1px solid rgba(255, 255, 255, 0.14)";
      btn.style.background = "rgba(255, 255, 255, 0.05)";
      btn.style.color = "#cbd5e1";
      btn.style.cursor = "pointer";
      btn.style.boxShadow = "none";
      btn.addEventListener("click", onClick);
      return btn;
    };

    // Auto-shown 1-tap Pause button only while Echo is actively speaking
    this.replayBtnEl = makeIconBtn("⏸", "Pause Echo audio", () => {
      this.togglePlayPauseOrReplay();
    });
    this.replayBtnEl.style.display = "none";

    // 1) Audio toggle (🔊 / 🔇) — top bar holds ONLY audio (+ auto-shown ⏸ while speaking)
    this.audioBtnEl = makeIconBtn("🔇", "Toggle foreground Echo WebAudio playback", () => {
      this.toggleAudio();
    });
    this.updateAudioButtonUI();

    // 2. Full-bleed Unified Echo Stage host (flex: 1; min-height: 0 so accessory drawer resizes smoothly)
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

    // 3. Live Reply Strip removed in v0.9.6 (Echo stage + <accessory> handle status cleanly)
    this.replyStripEl = null;

    // Listen for iframe tap-to-pause messages and <accessory> target persistence
    this._onWindowMessage = (ev) => {
      if (!ev || !ev.data || typeof ev.data !== "object") return;
      if (ev.data.type === "bottle_tap" || ev.data.type === "jar_toggle_pause") {
        this.togglePlayPauseOrReplay();
        return;
      }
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
    this.syncAudioLeaseFromServer();
    this.plugin.syncSidebarFooterClass();
    window.requestAnimationFrame(() => this.plugin.syncSidebarFooterClass());
  }

  async onClose() {
    if (this._onWindowMessage) {
      window.removeEventListener("message", this._onWindowMessage);
      this._onWindowMessage = null;
    }
    if (this._onVisibilityChange) {
      document.removeEventListener("visibilitychange", this._onVisibilityChange);
      this._onVisibilityChange = null;
    }
    this.closeBottleStream();
    this.stopKeepAlive();
    if (this._silentWavUrl) {
      try {
        URL.revokeObjectURL(this._silentWavUrl);
      } catch (_) {
        // ignore revoke errors
      }
      this._silentWavUrl = null;
    }
    this._silentKeepAliveEl = null;
    const heldLease = this.audioEnabled || this.leaseHolderClientId === this.clientId;
    this.audioEnabled = false;
    this.stopAndClearAudio();
    if (heldLease) {
      this.postAudioLease({ release: true, claim: false, playing: false, muted: true });
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch (_) {
        // ignore close errors
      }
      this.audioCtx = null;
    }
    this.clearAccessoryAutoCollapseTimer();
    this.unmountAccessoryIframe();
    this.unmountMainIframe();
    this.stageHostEl = null;
    this.accessoryDividerEl = null;
    this.accessoryDrawerEl = null;
    this.accessoryOpen = false;
    this._accessoryPinned = false;
    this.fallbackAudioEl = null;
    this.audioBtnEl = null;
    this.replayBtnEl = null;
    this.accessoryBtnEl = null;
    this.replyStripEl = null;
    this.inputEl = null;
    this.plugin.syncSidebarFooterClass();
    window.setTimeout(() => this.plugin.syncSidebarFooterClass(), 0);
  }
}

class EchoTerminalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.iframeEl = null;
    this.currentTarget = "gremlin";
  }

  getViewType() {
    return VIEW_TYPE_ECHO_TERMINAL;
  }

  getDisplayText() {
    return "Echo Terminal";
  }

  getIcon() {
    return "terminal";
  }

  buildIframeUrl(target = this.currentTarget || "gremlin") {
    const base = this.plugin.getNormalizedBaseUrl();
    if (!base) return "";
    return `${base}/term?target=${encodeURIComponent(target)}`;
  }

  setTarget(target) {
    if (!target) return;
    this.currentTarget = target;
    if (this.iframeEl && this.iframeEl.contentWindow) {
      try {
        this.iframeEl.contentWindow.postMessage({ type: "set_target", target }, "*");
      } catch (_) {
        // ignore postMessage errors
      }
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

    const iframeUrl = this.buildIframeUrl("gremlin");
    if (!iframeUrl) {
      const empty = container.createDiv({
        text: "Set Endpoint URL in Echo Focus Sender settings, then reopen Echo Terminal.",
      });
      empty.style.padding = "16px";
      empty.style.fontSize = "12px";
      empty.style.color = "#94a3b8";
      empty.style.flex = "1";
      this.iframeEl = null;
      return;
    }

    const iframe = container.createEl("iframe", {
      attr: {
        src: iframeUrl,
        allow: "clipboard-read; clipboard-write",
      },
    });
    iframe.style.border = "none";
    iframe.style.width = "100%";
    iframe.style.flex = "1";
    iframe.style.minHeight = "160px";
    iframe.style.background = "#050a0c";
    iframe.style.display = "block";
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
    this.registerView(VIEW_TYPE_ECHO_TERMINAL, (leaf) => new EchoTerminalView(leaf, this));

    this.addRibbonIcon("sparkles", "Open Echo Bottle", () => {
      this.activateBottleView();
    });

    this.addRibbonIcon("terminal", "Open Echo Terminal", () => {
      this.activateTerminalView();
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
      id: "open-echo-bottle",
      name: "Open Echo Bottle (Sidebar)",
      callback: async () => {
        await this.activateBottleView();
      },
    });

    this.addCommand({
      id: "open-echo-terminal",
      name: "Open Echo Terminal (libghostty PTY)",
      callback: async () => {
        await this.activateTerminalView();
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

    this.addCommand({
      id: "echo-look-here",
      name: "Echo: Look Here (send active note & cursor)",
      callback: async () => {
        const focus = this.buildFocusPayload(null);
        const headingPart = focus && focus.heading ? ` (heading: ${focus.heading})` : "";
        await this.sendPromptToEcho(`Look at this note/selection${headingPart}`, { includeSelection: true });
      },
    });

    this.addCommand({
      id: "echo-send-at-e",
      name: "Echo: Send @E: note/selection",
      callback: async () => {
        const f = this.app.workspace.getActiveFile() || this._lastKnownFile;
        const path = f ? f.path : "current note";
        await this.sendPromptToEcho(`Answer my @E: margin notes in ${path}`, { includeSelection: true });
      },
    });

    this.addCommand({
      id: "echo-check-pink-ink",
      name: "Echo: Check Pink Ink on Canvas",
      callback: async () => {
        const f = this.app.workspace.getActiveFile() || this._lastKnownFile;
        const path = f ? f.path : "current note";
        await this.sendPromptToEcho(`Check my latest pink-ink strokes on ${path}`, { includeSelection: false });
      },
    });

    this.addCommand({
      id: "echo-send-unified",
      name: "Echo: Send to Echo (quick drop)",
      callback: async () => {
        await this.dropContextToEcho({ comment: null });
      },
    });

    this.addCommand({
      id: "echo-send-unified-comment",
      name: "Echo: Send to Echo with Comment...",
      callback: async () => {
        await this.openDropWithCommentModal();
      },
    });

    this.addCommand({
      id: "echo-nudge-soft-turn",
      name: "Echo: Nudge Echo (soft turn)",
      callback: async () => {
        await this.nudgeEcho();
      },
    });

    this.addCommand({
      id: "echo-boop",
      name: "Echo: Boop",
      callback: async () => {
        await this.triggerBoop();
      },
    });

    this.addCommand({
      id: "echo-sync-focus",
      name: "Echo: Sync Focus Now",
      callback: async () => {
        this.pushContextToBottle(null);
        await this.sendActiveFocus({ manual: true, requireSelection: false, force: true });
      },
    });

    this.addCommand({
      id: "echo-reload-bottle",
      name: "Echo: Reload Echo Bottle",
      callback: () => {
        this.reloadBottleViews();
      },
    });

    this.addCommand({
      id: "echo-toggle-accessory",
      name: "Echo: Toggle Accessory Panel",
      callback: async () => {
        await this.toggleAccessoryPanel();
      },
    });

    this.addCommand({
      id: "echo-accessory-ambient",
      name: "Echo: Accessory -> Ambient",
      callback: async () => {
        await this.openAccessoryTarget("accessory");
      },
    });

    this.addCommand({
      id: "echo-accessory-moku",
      name: "Echo: Accessory -> Moku Oscilloscope",
      callback: async () => {
        await this.openAccessoryTarget("moku");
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
    workspace.revealLeaf(leaf);
    this.pushContextToBottle(null);
  }

  async activateTerminalView(target = null) {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO_TERMINAL)[0] || null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE_ECHO_TERMINAL, active: true });
    }
    workspace.revealLeaf(leaf);
    if (target && leaf.view && typeof leaf.view.setTarget === "function") {
      leaf.view.setTarget(target);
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

  async sendPromptToEcho(rawText, { includeSelection = true } = {}) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
    if (leaves && leaves.length && leaves[0].view && typeof leaves[0].view.sendToEcho === "function") {
      await leaves[0].view.sendToEcho(rawText, { includeSelection });
      return;
    }
    const msg = (rawText || "").trim();
    if (!msg) return;
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return;
    }
    const focusPayload = this.buildFocusPayload(null);
    await this.sendActiveFocus({ manual: false, requireSelection: false, force: true });
    const fileLabel =
      (focusPayload && focusPayload.path) ||
      (this._lastKnownFile && this._lastKnownFile.path) ||
      "Obsidian";
    let outbound = `[Obsidian: ${fileLabel}] ${msg}`;
    if (includeSelection && focusPayload && focusPayload.selection_preview) {
      const sel = focusPayload.selection_preview.slice(0, 400);
      outbound += `\nSelection: "${sel}"`;
    }
    try {
      await requestUrl({
        url: `${base}/api/send`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          text: outbound,
          device: this.getDeviceLabel(),
        }),
        throw: true,
      });
      this.showInfoNotice("Sent to Echo ✓");
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Echo send failed: ${detail}`);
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

  async buildUnifiedDropPayload(comment = null) {
    const file = this.app.workspace.getActiveFile() || this._lastKnownFile;
    if (!file) return null;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    let line = null;
    let cursorLine0 = 0;
    let selection = null;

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
    }

    const heading = this.extractHeading(file, cursorLine0);
    let resolvedLinks = [];
    if (selection) {
      resolvedLinks = this.resolveOneHopLinks(selection, file.path);
    } else {
      let bodyText = "";
      try {
        bodyText = await this.app.vault.cachedRead(file);
      } catch (_) {
        bodyText = "";
      }
      resolvedLinks = this.resolveOneHopLinks(bodyText, file.path);
    }

    const cleanComment = typeof comment === "string" ? comment.trim().slice(0, 2000) : "";
    const payload = {
      path: file.path,
      heading: heading || null,
      line,
      resolved_links: resolvedLinks,
      comment: cleanComment || null,
      device: this.getDeviceLabel(),
      ts: new Date().toISOString(),
    };
    if (selection) {
      payload.selection = selection;
    }
    return payload;
  }

  async dropContextToEcho({ comment = null, prebuiltPayload = null } = {}) {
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
    if (typeof comment === "string" && comment.trim()) {
      payload.comment = comment.trim().slice(0, 2000);
    }
    this.pushContextToBottle(null);

    try {
      const res = await requestUrl({
        url: `${base}/v1/context/obsidian/drop`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify(payload),
        throw: true,
      });
      const data = res && res.json ? res.json : {};
      if (data.auto_nudged) {
        const totalNudged = data.nudged_drops || data.soft_turn_threshold || 3;
        this.showInfoNotice(`Dropped & woke Echo (${totalNudged} drops) ✓`);
        if (this.settings && this.settings.autoPeekAccessory) {
          const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
          if (leaves && leaves.length && leaves[0].view && typeof leaves[0].view.peekAccessory === "function") {
            leaves[0].view.peekAccessory(12000);
          }
        }
      } else {
        const cnt = data.count ?? 1;
        const thr = data.soft_turn_threshold ?? 3;
        const linkNote =
          Array.isArray(payload.resolved_links) && payload.resolved_links.length
            ? ` · ${payload.resolved_links.length} link(s)`
            : "";
        this.showInfoNotice(`Dropped to Echo (${cnt}/${thr}${linkNote}) ✓`);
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
    const modal = new EchoDropCommentModal(this.app, payload, async (commentText) => {
      await this.dropContextToEcho({ comment: commentText, prebuiltPayload: payload });
    });
    modal.open();
  }

  async nudgeEcho() {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return;
    }
    try {
      const res = await requestUrl({
        url: `${base}/v1/context/obsidian/nudge`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({ device: this.getDeviceLabel() }),
        throw: true,
      });
      const data = res && res.json ? res.json : {};
      if (data.declined) {
        this.showInfoNotice("👀 Nothing new in queue!");
        return false;
      }
      const cnt = data.count ?? 1;
      this.showInfoNotice(`Nudged Echo (${cnt} drop${cnt === 1 ? "" : "s"}) ✓`);
      if (this.settings && this.settings.autoPeekAccessory) {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_ECHO_BOTTLE);
        if (leaves && leaves.length && leaves[0].view && typeof leaves[0].view.peekAccessory === "function") {
          leaves[0].view.peekAccessory(12000);
        }
      }
      return true;
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      new Notice(`Echo nudge failed: ${detail}`);
      return false;
    }
  }

  async triggerBoop() {
    const base = this.getNormalizedBaseUrl();
    if (!base) {
      new Notice("Echo Focus Sender: configure Endpoint URL in settings");
      return;
    }
    try {
      await requestUrl({
        url: `${base}/v1/input/pencil`,
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          action: "boop",
          device: this.getDeviceLabel(),
          pressure: 0.9,
        }),
        throw: false,
      });
    } catch (_) {
      // fail open offline
    }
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
    contentEl.createEl("h3", { text: "Send to Echo" });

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

    const inputEl = contentEl.createEl("textarea", {
      attr: {
        rows: "3",
        placeholder: "Optional comment for Echo (leave empty for plain context drop)…",
      },
    });
    inputEl.style.width = "100%";
    inputEl.style.marginBottom = "10px";
    inputEl.style.boxSizing = "border-box";

    const btnRow = contentEl.createDiv();
    btnRow.style.display = "flex";
    btnRow.style.justifyContent = "flex-end";
    btnRow.style.gap = "8px";

    const cancelBtn = btnRow.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());

    const submitBtn = btnRow.createEl("button", {
      text: "Drop to Echo",
      cls: "mod-cta",
      attr: { type: "button" },
    });

    const submit = async () => {
      if (this._submitted) return;
      this._submitted = true;
      const val = (inputEl.value || "").trim();
      this.close();
      await this.onSubmit(val || null);
    };

    submitBtn.addEventListener("click", submit);
    inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submit();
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
      .setName("Auto-peek accessory on inbound message (12s)")
      .setDesc("Automatically open the <accessory> panel for 12s on inbound messages (unless manually pinned)")
      .addToggle((toggle) =>
        toggle.setValue(Boolean(this.plugin.settings.autoPeekAccessory)).onChange(async (value) => {
          this.plugin.settings.autoPeekAccessory = value;
          await this.plugin.saveSettings();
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
