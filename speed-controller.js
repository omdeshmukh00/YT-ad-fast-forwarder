(() => {
  "use strict";

  if (window.__universalSpeedControllerInitialized) {
    return;
  }
  window.__universalSpeedControllerInitialized = true;

  const MIN_SPEED = 0.25;
  const MAX_SPEED = 4.0;
  const STEP_SPEED = 0.05;
  const AD_SPEED_CANDIDATES = [16.0, 8.0, 4.0];
  const PRESETS = [
    { value: 1.0, label: "1.0", subLabel: "Normal" },
    { value: 1.25, label: "1.25" },
    { value: 1.5, label: "1.5" },
    { value: 2.0, label: "2.0" },
    { value: 3.0, label: "3.0" }
  ];

  const MIN_VIDEO_WIDTH = 160;
  const MIN_VIDEO_HEIGHT = 90;
  const IDLE_HIDE_DELAY_MS = 2800;
  const SYNC_INTERVAL_MS = 250;
  const SKIP_CLICK_THROTTLE_MS = 850;

  const IS_YOUTUBE = /(^|\.)youtube\.com$/i.test(window.location.hostname);

  const AD_CLASS_OR_ID_PATTERN =
    /(^|[^a-z])(ad-showing|ad-playing|ad-interrupting|vjs-ad-playing|jw-flag-ads|ima-ad-playing|ima-ad-container|videoAdUi|ad-overlay|ad-container|ad-badge|ad-timer|ad-countdown|ad-info|skip-ad|adOverlay|adContainer|adBadge|adTimer|adCountdown|adInfo|skipAd|AdOverlay|AdContainer|AdBadge|AdTimer|AdCountdown)/;

  const OTT_SKIP_SELECTORS = [
    ".videoAdUiSkipButton",
    ".videoAdUiSkipButtonExperimentalText",
    'button[aria-label*="Skip Ad" i]',
    'button[aria-label*="Skip Ads" i]'
  ];

  const AD_TEXT_PATTERNS = [
    /^Ad$/i,
    /^Ad\s*[•·:\-|]\s*\d+/i,
    /^Ad\s+\d+\s*(?:of|\/)\s*\d+/i,
    /^Ads?\s*(?:will\s+)?(?:end|ends|remaining|left)\s*(?:in)?\s*\d*/i,
    /^(?:Your\s+)?video\s+will\s+(?:resume|play|start)\s+after\s+(?:the\s+)?ad/i,
    /^Skip\s+Ads?$/i,
    /^Sponsored\s*[•·:\-|]?\s*Ad$/i,
    /^Advertisement$/i
  ];

  const AD_URL_PATTERN =
    /(doubleclick\.net|googlesyndication\.com|imasdk\.googleapis\.com|\/gampad\/ads|adsystem\.com|serving-sys\.com|\/vast\/|\/vmap\/)/i;
  const AD_TOKEN_PATTERN =
    /(^|[-_.\s])(ad|ads|ad-video|preroll|midroll)([-_.\s]|$)/i;

  let isAdAutoSkipEnabled = true;
  let isSpeedUIEnabled = true;

  // Per-tab cached state: speed & non-ad mute state reset to defaults (1.0 / unmuted) in new tabs.
  let tabDesiredRate = 1.0;
  let tabDesiredMuted = false;
  let hasObservedNonAdMute = false;
  let postAdRestoreUntil = 0;

  let hostEl = null;
  let shadow = null;
  let fabBtn = null;
  let fabLabel = null;
  let popupEl = null;
  let readoutEl = null;
  let sliderEl = null;
  let minusBtn = null;
  let plusBtn = null;
  let presetButtons = [];

  let activeVideo = null;
  let isPopupOpen = false;
  let isHoveringUI = false;
  let isApplyingRate = false;
  let idleTimer = null;
  let rafSyncPending = false;
  let lastPointerX = -1;
  let lastPointerY = -1;

  // OTT ad tracking state
  let isHandlingOttAd = false;
  let preAdMuted = false;
  let adVideoRef = null;
  let lastOttSkipClickTime = 0;

  // Track last media load timestamp on YouTube to distinguish player resets from native speed picks
  let lastMediaLoadTime = 0;

  // Custom dragged position relative to the active video rect (null = default corner)
  let customOffset = null;
  let dragState = null;

  const boundVideos = new WeakSet();

  function clampSpeed(value) {
    const rounded = Math.round(value / STEP_SPEED) * STEP_SPEED;
    return Math.min(MAX_SPEED, Math.max(MIN_SPEED, Number(rounded.toFixed(2))));
  }

  function formatBadgeSpeed(rate) {
    const rounded = Number(rate.toFixed(2));
    if (Number.isInteger(rounded)) {
      return `${rounded}x`;
    }
    if (Number((rounded * 10).toFixed(4)) % 1 === 0) {
      return `${rounded.toFixed(1)}x`;
    }
    return `${rounded.toFixed(2)}x`;
  }

  function formatReadoutSpeed(rate) {
    return `${rate.toFixed(2)}x`;
  }

  function isYouTubeAdActive(video) {
    if (!IS_YOUTUBE || !video || !video.closest) {
      return false;
    }
    const player = video.closest(".html5-video-player");
    if (!player) {
      return false;
    }
    return (
      player.classList.contains("ad-showing") ||
      player.classList.contains("ad-interrupting")
    );
  }

  function isElementVisible(el, minWidth = 1, minHeight = 1) {
    if (!el || !el.isConnected) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= minWidth && rect.height >= minHeight;
  }

  function rectsIntersect(a, b) {
    return (
      a.left < b.right &&
      a.right > b.left &&
      a.top < b.bottom &&
      a.bottom > b.top
    );
  }

  function getIntersectionArea(rect) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (right <= left || bottom <= top) {
      return 0;
    }
    return (right - left) * (bottom - top);
  }

  function isPointInRect(x, y, rect) {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function collectAllVideos(root, results = []) {
    if (!root) {
      return results;
    }

    const videos = root.querySelectorAll ? root.querySelectorAll("video") : [];
    for (const video of videos) {
      results.push(video);
    }

    const allElements = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of allElements) {
      if (el.shadowRoot && el !== hostEl) {
        collectAllVideos(el.shadowRoot, results);
      }
    }

    return results;
  }

  function findPrimaryVideo() {
    const allVideos = collectAllVideos(document);
    const candidates = [];

    for (const video of allVideos) {
      if (!isElementVisible(video, MIN_VIDEO_WIDTH, MIN_VIDEO_HEIGHT)) {
        continue;
      }
      const rect = video.getBoundingClientRect();
      const visibleArea = getIntersectionArea(rect);
      if (visibleArea <= 0) {
        continue;
      }
      const isPlaying = !video.paused && !video.ended && video.readyState >= 2;
      const isHovered =
        lastPointerX >= 0 &&
        lastPointerY >= 0 &&
        isPointInRect(lastPointerX, lastPointerY, rect);

      candidates.push({
        video,
        visibleArea,
        isPlaying,
        isHovered,
        hasSource: Boolean(video.currentSrc || video.src || video.readyState > 0)
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    candidates.sort((a, b) => {
      if (a.isPlaying !== b.isPlaying) {
        return a.isPlaying ? -1 : 1;
      }
      if (a.isHovered !== b.isHovered) {
        return a.isHovered ? -1 : 1;
      }
      if (a.hasSource !== b.hasSource) {
        return a.hasSource ? -1 : 1;
      }
      return b.visibleArea - a.visibleArea;
    });

    return candidates[0].video;
  }

  function getPlayerRoot(video) {
    if (!video || !video.isConnected) {
      return null;
    }
    const videoRect = video.getBoundingClientRect();
    let current = video.parentElement;
    let best = video.parentElement || document.body;

    for (let depth = 0; depth < 8 && current; depth++) {
      if (current === document.body || current === document.documentElement) {
        break;
      }
      const rect = current.getBoundingClientRect();
      // Stop expanding if the ancestor grows much larger than the video player area
      if (
        rect.width <= Math.max(videoRect.width * 1.35, videoRect.width + 120) &&
        rect.height <= Math.max(videoRect.height * 1.35, videoRect.height + 160)
      ) {
        best = current;
      }
      current = current.parentElement;
    }

    return best;
  }

  function isSubtitleOrExcludedElement(el) {
    if (!el || (hostEl && hostEl.contains(el))) {
      return true;
    }
    if (
      el.closest &&
      el.closest(
        '[class*="caption" i], [class*="subtitle" i], [data-testid*="subtitle" i], [data-testid*="caption" i]'
      )
    ) {
      return true;
    }
    return false;
  }

  function isExplicitAdPlayingClass(el) {
    const classStr = typeof el.className === "string" ? el.className : "";
    return /(^|[-_\s])(ad-showing|ad-playing|ad-interrupting|vjs-ad-playing|jw-flag-ads|ima-ad-playing)([-_\s]|$)/i.test(
      classStr
    );
  }

  function detectOttAd(video) {
    if (IS_YOUTUBE || !video || !video.isConnected) {
      return false;
    }

    const videoSrc = video.currentSrc || video.src || "";
    if (videoSrc && AD_URL_PATTERN.test(videoSrc)) {
      return true;
    }

    const videoIdent = `${video.id || ""} ${typeof video.className === "string" ? video.className : ""}`;
    if (AD_TOKEN_PATTERN.test(videoIdent)) {
      return true;
    }

    const videoRect = video.getBoundingClientRect();
    if (videoRect.width < MIN_VIDEO_WIDTH || videoRect.height < MIN_VIDEO_HEIGHT) {
      return false;
    }

    // Check ancestor classes directly up to body
    let ancestor = video.parentElement;
    for (let i = 0; i < 8 && ancestor && ancestor !== document.documentElement; i++) {
      if (isExplicitAdPlayingClass(ancestor)) {
        return true;
      }
      ancestor = ancestor.parentElement;
    }

    const playerRoot = getPlayerRoot(video);
    if (!playerRoot) {
      return false;
    }

    // Check known visible ad overlay containers & ad badges inside the player
    const overlayCandidates = playerRoot.querySelectorAll(
      "div, span, p, button, a, label, strong, iframe, section, aside"
    );
    for (const node of overlayCandidates) {
      if (isSubtitleOrExcludedElement(node)) {
        continue;
      }
      if (!isElementVisible(node, 14, 12)) {
        continue;
      }
      const nodeRect = node.getBoundingClientRect();
      if (!rectsIntersect(nodeRect, videoRect)) {
        continue;
      }

      const classStr = typeof node.className === "string" ? node.className : "";
      const testId = node.getAttribute("data-testid") || "";
      const ariaLabel = node.getAttribute("aria-label") || "";
      const ident = `${classStr} ${testId} ${node.id || ""}`;

      if (AD_CLASS_OR_ID_PATTERN.test(ident)) {
        if (isExplicitAdPlayingClass(node)) {
          return true;
        }
        const hasContent =
          node.textContent.trim().length > 0 ||
          Boolean(node.querySelector("video, iframe, button, img"));
        if (hasContent) {
          return true;
        }
      }

      if (/^Skip\s+Ads?$/i.test(ariaLabel.trim())) {
        return true;
      }

      if (
        node.children.length <= 2 &&
        nodeRect.width <= videoRect.width * 0.65 &&
        nodeRect.height <= 120
      ) {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 60) {
          continue;
        }
        if (/\bad[-\s]?free\b/i.test(text) || /^Ad\s+in\b/i.test(text)) {
          continue;
        }
        for (const pattern of AD_TEXT_PATTERNS) {
          if (pattern.test(text)) {
            return true;
          }
        }
      }
    }

    return false;
  }

  function findOttSkipButton(video) {
    if (!video || !video.isConnected) {
      return null;
    }
    const videoRect = video.getBoundingClientRect();
    const playerRoot = getPlayerRoot(video);
    if (!playerRoot) {
      return null;
    }

    const isClickable = (el) => {
      if (!el || isSubtitleOrExcludedElement(el)) {
        return false;
      }
      if (!isElementVisible(el, 24, 16)) {
        return false;
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") {
        return false;
      }
      const style = window.getComputedStyle(el);
      if (style.pointerEvents === "none") {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rectsIntersect(rect, videoRect);
    };

    for (const selector of OTT_SKIP_SELECTORS) {
      const matches = playerRoot.querySelectorAll(selector);
      for (const el of matches) {
        if (isClickable(el)) {
          return el;
        }
      }
    }

    const buttons = playerRoot.querySelectorAll('button, [role="button"], a');
    for (const btn of buttons) {
      if (!isClickable(btn)) {
        continue;
      }
      const classStr = typeof btn.className === "string" ? btn.className : "";
      const testId = btn.getAttribute("data-testid") || "";
      if (/(^|[^a-z])(skip-ad|skipAd|SkipAd)/i.test(`${classStr} ${testId}`)) {
        return btn;
      }
      const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
      if (/^Skip(\s+Ads?)?(\s*[›»\u203a>])?$/i.test(text) && !/intro|recap/i.test(text)) {
        return btn;
      }
    }

    return null;
  }

  function triggerOttSkipClick(button) {
    const now = Date.now();
    if (now - lastOttSkipClickTime < SKIP_CLICK_THROTTLE_MS) {
      return;
    }
    lastOttSkipClickTime = now;

    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;

    if (chrome.runtime?.id) {
      try {
        chrome.runtime.sendMessage({ action: "TRUSTED_CLICK", x, y }, (response) => {
          const err = chrome.runtime.lastError;
          if (err || (response && response.ok === false)) {
            try {
              button.click();
            } catch (_) {
              // Ignore fallback click errors
            }
          }
        });
        return;
      } catch (_) {
        // Fallback below
      }
    }

    try {
      button.click();
    } catch (_) {
      // Ignore fallback click errors
    }
  }

  function applyMaxAdPlaybackRate(video) {
    if (!video || !video.isConnected) {
      return;
    }
    for (const rate of AD_SPEED_CANDIDATES) {
      if (Math.abs(video.playbackRate - rate) < 0.01) {
        return;
      }
      try {
        video.playbackRate = rate;
        if (video.playbackRate > 1.0) {
          return;
        }
      } catch (_) {
        // Try next lower supported rate
      }
    }
  }

  function restoreOttVideoAfterAd(video, nextVideo) {
    if (!isHandlingOttAd) {
      return;
    }
    const targetMute = hasObservedNonAdMute ? Boolean(tabDesiredMuted) : false;
    const targets = new Set();
    if (adVideoRef && adVideoRef.isConnected) {
      targets.add(adVideoRef);
    }
    if (video && video.isConnected) {
      targets.add(video);
    }
    if (nextVideo && nextVideo.isConnected) {
      targets.add(nextVideo);
    }

    for (const target of targets) {
      try {
        target.muted = targetMute;
      } catch (_) {
        // Ignore media property errors
      }
      applyPlaybackRateSafely(target, tabDesiredRate);
    }

    postAdRestoreUntil = Date.now() + 1500;
    isHandlingOttAd = false;
    preAdMuted = false;
    adVideoRef = null;
  }

  function applyPlaybackRateSafely(video, rate) {
    if (!video || !video.isConnected) {
      return;
    }
    isApplyingRate = true;
    try {
      if ("preservesPitch" in video) {
        video.preservesPitch = true;
      }
      if (Math.abs(video.playbackRate - rate) > 0.01) {
        video.playbackRate = rate;
      }
    } catch (_) {
      // Ignore playbackRate errors on unready media
    } finally {
      isApplyingRate = false;
    }
  }

  function getMountTarget() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl && fsEl.tagName !== "VIDEO") {
      return fsEl;
    }
    return document.body || document.documentElement;
  }

  function ensureUI() {
    if (hostEl && hostEl.isConnected) {
      const target = getMountTarget();
      if (target && hostEl.parentElement !== target) {
        target.appendChild(hostEl);
      }
      return;
    }

    if (!hostEl) {
      hostEl = document.createElement("div");
      hostEl.id = "aff-speed-controller-host";
      hostEl.style.cssText = [
        "position: fixed",
        "inset: 0",
        "pointer-events: none",
        "z-index: 2147483647"
      ].join("; ");

      shadow = hostEl.attachShadow({ mode: "open" });

      const style = document.createElement("style");
      style.textContent = `
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }

        * {
          box-sizing: border-box;
          user-select: none;
          -webkit-user-select: none;
        }

        .aff-fab {
          position: fixed;
          width: 44px;
          height: 44px;
          border-radius: 50%;
          border: 1.5px solid rgba(255, 255, 255, 0.28);
          background: rgba(18, 18, 22, 0.82);
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
          color: #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          pointer-events: auto;
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
          transition: opacity 0.22s ease, transform 0.15s ease, border-color 0.2s ease, background-color 0.2s ease;
          opacity: 0.9;
          padding: 0;
          margin: 0;
          outline: none;
          touch-action: none;
        }

        .aff-fab.idle {
          opacity: 0.35;
        }

        .aff-fab:hover,
        .aff-fab.open {
          opacity: 1 !important;
          transform: scale(1.06);
          border-color: rgba(255, 255, 255, 0.6);
          background: rgba(28, 28, 34, 0.94);
        }

        .aff-fab.custom-speed {
          border-color: rgba(255, 59, 92, 0.9);
          box-shadow: 0 0 0 2px rgba(255, 59, 92, 0.22), 0 4px 16px rgba(0, 0, 0, 0.45);
        }

        .aff-fab.ad-active {
          border-color: #f59e0b;
          background: rgba(245, 158, 11, 0.22);
          box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35), 0 4px 16px rgba(0, 0, 0, 0.45);
        }

        .aff-fab-label {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: -0.02em;
          line-height: 1;
          font-variant-numeric: tabular-nums;
          pointer-events: none;
        }

        .aff-popup {
          position: fixed;
          width: 320px;
          padding: 16px 16px 14px;
          border-radius: 18px;
          background: rgba(22, 22, 26, 0.92);
          backdrop-filter: blur(18px);
          -webkit-backdrop-filter: blur(18px);
          border: 1px solid rgba(255, 255, 255, 0.14);
          box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
          color: #ffffff;
          pointer-events: auto;
          display: none;
          flex-direction: column;
          gap: 14px;
        }

        .aff-popup.open {
          display: flex;
        }

        .aff-readout {
          text-align: center;
          font-size: 22px;
          font-weight: 700;
          line-height: 1.1;
          font-variant-numeric: tabular-nums;
          letter-spacing: -0.02em;
          color: #ffffff;
        }

        .aff-slider-row {
          display: flex;
          align-items: center;
          gap: 12px;
        }

        .aff-step-btn {
          width: 34px;
          height: 34px;
          border-radius: 50%;
          border: none;
          background: rgba(255, 255, 255, 0.12);
          color: #ffffff;
          font-size: 20px;
          font-weight: 500;
          line-height: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          flex-shrink: 0;
          transition: background-color 0.15s ease, transform 0.1s ease;
          padding: 0;
        }

        .aff-step-btn:hover {
          background: rgba(255, 255, 255, 0.24);
        }

        .aff-step-btn:active {
          transform: scale(0.94);
        }

        .aff-slider {
          -webkit-appearance: none;
          appearance: none;
          flex: 1;
          height: 5px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.25);
          outline: none;
          cursor: pointer;
          margin: 0;
        }

        .aff-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #ffffff;
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
          cursor: pointer;
          transition: transform 0.12s ease;
        }

        .aff-slider::-webkit-slider-thumb:hover {
          transform: scale(1.14);
        }

        .aff-presets {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 6px;
          align-items: start;
        }

        .aff-preset-wrap {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 4px;
        }

        .aff-preset-btn {
          width: 100%;
          height: 32px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.1);
          color: #f4f4f5;
          font-size: 13px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          cursor: pointer;
          transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
          padding: 0;
        }

        .aff-preset-btn:hover {
          background: rgba(255, 255, 255, 0.22);
        }

        .aff-preset-btn.active {
          background: #ffffff;
          color: #111115;
          border-color: #ffffff;
        }

        .aff-preset-sub {
          font-size: 10px;
          color: rgba(255, 255, 255, 0.7);
          line-height: 1;
        }
      `;

      fabBtn = document.createElement("button");
      fabBtn.type = "button";
      fabBtn.className = "aff-fab";
      fabBtn.title = "Playback Speed (drag to move, click to open)";
      fabLabel = document.createElement("span");
      fabLabel.className = "aff-fab-label";
      fabLabel.textContent = "1x";
      fabBtn.appendChild(fabLabel);

      popupEl = document.createElement("div");
      popupEl.className = "aff-popup";
      popupEl.setAttribute("role", "dialog");
      popupEl.setAttribute("aria-label", "Playback Speed Control");

      readoutEl = document.createElement("div");
      readoutEl.className = "aff-readout";
      readoutEl.textContent = "1.00x";

      const sliderRow = document.createElement("div");
      sliderRow.className = "aff-slider-row";

      minusBtn = document.createElement("button");
      minusBtn.type = "button";
      minusBtn.className = "aff-step-btn";
      minusBtn.textContent = "−";
      minusBtn.title = "Decrease speed by 0.05x";

      sliderEl = document.createElement("input");
      sliderEl.type = "range";
      sliderEl.className = "aff-slider";
      sliderEl.min = String(MIN_SPEED);
      sliderEl.max = String(MAX_SPEED);
      sliderEl.step = String(STEP_SPEED);
      sliderEl.value = "1";

      plusBtn = document.createElement("button");
      plusBtn.type = "button";
      plusBtn.className = "aff-step-btn";
      plusBtn.textContent = "+";
      plusBtn.title = "Increase speed by 0.05x";

      sliderRow.append(minusBtn, sliderEl, plusBtn);

      const presetsRow = document.createElement("div");
      presetsRow.className = "aff-presets";
      presetButtons = [];

      for (const preset of PRESETS) {
        const wrap = document.createElement("div");
        wrap.className = "aff-preset-wrap";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "aff-preset-btn";
        btn.textContent = preset.label;
        btn.dataset.speed = String(preset.value);
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          applySpeedToActiveVideo(preset.value);
        });

        wrap.appendChild(btn);
        if (preset.subLabel) {
          const sub = document.createElement("span");
          sub.className = "aff-preset-sub";
          sub.textContent = preset.subLabel;
          wrap.appendChild(sub);
        }

        presetsRow.appendChild(wrap);
        presetButtons.push(btn);
      }

      popupEl.append(readoutEl, sliderRow, presetsRow);
      shadow.append(style, fabBtn, popupEl);

      wireUIEvents();
    }

    const mountTarget = getMountTarget();
    if (mountTarget && hostEl.parentElement !== mountTarget) {
      mountTarget.appendChild(hostEl);
    }
  }

  function blockPlayerPropagation(el) {
    const events = [
      "click",
      "dblclick",
      "mousedown",
      "mouseup",
      "pointerdown",
      "pointerup",
      "touchstart",
      "touchend"
    ];
    for (const evtName of events) {
      el.addEventListener(evtName, (e) => {
        e.stopPropagation();
      });
    }
  }

  function wireUIEvents() {
    blockPlayerPropagation(fabBtn);
    blockPlayerPropagation(popupEl);

    fabBtn.addEventListener("mouseenter", () => {
      isHoveringUI = true;
      wakeUI();
    });
    fabBtn.addEventListener("mouseleave", () => {
      isHoveringUI = false;
      scheduleIdleFade();
    });

    popupEl.addEventListener("mouseenter", () => {
      isHoveringUI = true;
      wakeUI();
    });
    popupEl.addEventListener("mouseleave", () => {
      isHoveringUI = false;
      scheduleIdleFade();
    });

    fabBtn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) {
        return;
      }
      e.stopPropagation();
      const rect = fabBtn.getBoundingClientRect();
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origLeft: rect.left,
        origTop: rect.top,
        moved: false
      };
      try {
        fabBtn.setPointerCapture(e.pointerId);
      } catch (_) {
        // Ignore pointer capture errors
      }
    });

    fabBtn.addEventListener("pointermove", (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) {
        return;
      }
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (!dragState.moved && Math.hypot(dx, dy) > 5) {
        dragState.moved = true;
      }
      if (!dragState.moved || !activeVideo) {
        return;
      }

      const videoRect = activeVideo.getBoundingClientRect();
      const newLeft = Math.min(
        window.innerWidth - 52,
        Math.max(8, dragState.origLeft + dx)
      );
      const newTop = Math.min(
        window.innerHeight - 52,
        Math.max(8, dragState.origTop + dy)
      );

      customOffset = {
        x: newLeft - videoRect.left,
        y: newTop - videoRect.top
      };
      positionElements();
    });

    const endDrag = (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) {
        return;
      }
      const wasMoved = dragState.moved;
      dragState = null;
      if (!wasMoved) {
        togglePopup();
      }
    };

    fabBtn.addEventListener("pointerup", endDrag);
    fabBtn.addEventListener("pointercancel", () => {
      dragState = null;
    });

    minusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      applySpeedToActiveVideo(clampSpeed(tabDesiredRate - STEP_SPEED));
    });

    plusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      applySpeedToActiveVideo(clampSpeed(tabDesiredRate + STEP_SPEED));
    });

    sliderEl.addEventListener("input", (e) => {
      e.stopPropagation();
      const val = parseFloat(sliderEl.value);
      if (Number.isFinite(val)) {
        applySpeedToActiveVideo(val);
      }
    });

    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!isPopupOpen || !hostEl) {
          return;
        }
        const path = typeof e.composedPath === "function" ? e.composedPath() : [];
        if (path.includes(fabBtn) || path.includes(popupEl)) {
          return;
        }
        closePopup();
      },
      true
    );

    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && isPopupOpen) {
          closePopup();
        }
      },
      true
    );
  }

  function updateUIReadout(rate) {
    if (!fabBtn || !popupEl) {
      return;
    }

    const clamped = Math.min(MAX_SPEED, Math.max(MIN_SPEED, rate));
    fabLabel.textContent = formatBadgeSpeed(rate);
    fabBtn.classList.remove("ad-active");
    fabBtn.classList.toggle("custom-speed", Math.abs(rate - 1.0) > 0.01);

    readoutEl.textContent = formatReadoutSpeed(rate);
    sliderEl.value = String(clamped);

    const percent = ((clamped - MIN_SPEED) / (MAX_SPEED - MIN_SPEED)) * 100;
    sliderEl.style.background = `linear-gradient(to right, #ffffff 0%, #ffffff ${percent}%, rgba(255, 255, 255, 0.25) ${percent}%, rgba(255, 255, 255, 0.25) 100%)`;

    for (const btn of presetButtons) {
      const btnSpeed = parseFloat(btn.dataset.speed);
      const isMatch = Math.abs(rate - btnSpeed) < 0.015;
      btn.classList.toggle("active", isMatch);
    }
  }

  function applySpeedToActiveVideo(newRate) {
    const clamped = clampSpeed(newRate);
    tabDesiredRate = clamped;

    if (activeVideo && activeVideo.isConnected) {
      if (!isYouTubeAdActive(activeVideo) && !isHandlingOttAd) {
        applyPlaybackRateSafely(activeVideo, clamped);
      }
    }

    updateUIReadout(clamped);
    wakeUI();
  }

  function togglePopup() {
    if (isPopupOpen) {
      closePopup();
    } else {
      openPopup();
    }
  }

  function openPopup() {
    isPopupOpen = true;
    fabBtn.classList.add("open");
    popupEl.classList.add("open");
    updateUIReadout(tabDesiredRate);
    positionElements();
    wakeUI();
  }

  function closePopup() {
    isPopupOpen = false;
    if (fabBtn) {
      fabBtn.classList.remove("open");
    }
    if (popupEl) {
      popupEl.classList.remove("open");
    }
    scheduleIdleFade();
  }

  function positionElements() {
    if (!hostEl || !fabBtn || !activeVideo || !activeVideo.isConnected) {
      return;
    }

    const rect = activeVideo.getBoundingClientRect();
    const visibleLeft = Math.max(8, rect.left);
    const visibleTop = Math.max(8, rect.top);
    const visibleRight = Math.min(window.innerWidth - 8, rect.right);
    const visibleBottom = Math.min(window.innerHeight - 8, rect.bottom);

    if (visibleRight - visibleLeft < 80 || visibleBottom - visibleTop < 80) {
      hostEl.style.display = "none";
      return;
    }
    hostEl.style.display = isSpeedUIEnabled ? "block" : "none";

    const fabSize = 44;
    let fabLeft;
    let fabTop;

    if (customOffset) {
      fabLeft = rect.left + customOffset.x;
      fabTop = rect.top + customOffset.y;
    } else {
      fabLeft = visibleRight - fabSize - 18;
      fabTop = visibleTop + 72;
      if (fabTop + fabSize > visibleBottom - 56) {
        fabTop = visibleTop + 14;
      }
    }

    fabLeft = Math.min(window.innerWidth - fabSize - 8, Math.max(8, fabLeft));
    fabTop = Math.min(window.innerHeight - fabSize - 8, Math.max(8, fabTop));

    fabBtn.style.left = `${Math.round(fabLeft)}px`;
    fabBtn.style.top = `${Math.round(fabTop)}px`;

    if (isPopupOpen && popupEl) {
      const popupWidth = 320;
      const popupHeight = popupEl.offsetHeight || 168;
      const gap = 10;

      let popupLeft = fabLeft + fabSize - popupWidth;
      if (popupLeft < 10) {
        popupLeft = fabLeft;
      }
      popupLeft = Math.min(window.innerWidth - popupWidth - 10, Math.max(10, popupLeft));

      let popupTop = fabTop + fabSize + gap;
      if (popupTop + popupHeight > window.innerHeight - 10) {
        popupTop = fabTop - popupHeight - gap;
      }
      popupTop = Math.min(window.innerHeight - popupHeight - 10, Math.max(10, popupTop));

      popupEl.style.left = `${Math.round(popupLeft)}px`;
      popupEl.style.top = `${Math.round(popupTop)}px`;
    }
  }

  function wakeUI() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (fabBtn) {
      fabBtn.classList.remove("idle");
    }
    scheduleIdleFade();
  }

  function scheduleIdleFade() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (isPopupOpen || isHoveringUI || !fabBtn) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!isPopupOpen && !isHoveringUI && fabBtn) {
        fabBtn.classList.add("idle");
      }
    }, IDLE_HIDE_DELAY_MS);
  }

  function bindVideoListeners(video) {
    if (!video || boundVideos.has(video)) {
      return;
    }
    boundVideos.add(video);

    const markLoad = () => {
      lastMediaLoadTime = Date.now();
    };

    const reapplyDesiredState = () => {
      if (isYouTubeAdActive(video) || isHandlingOttAd) {
        return;
      }
      if (Math.abs(video.playbackRate - tabDesiredRate) > 0.01) {
        applyPlaybackRateSafely(video, tabDesiredRate);
      }
      if (Date.now() < postAdRestoreUntil && hasObservedNonAdMute) {
        try {
          if (video.muted !== tabDesiredMuted) {
            video.muted = tabDesiredMuted;
          }
        } catch (_) {
          // Ignore mute restore errors
        }
      }
    };

    video.addEventListener("loadstart", markLoad);
    video.addEventListener("loadedmetadata", () => {
      markLoad();
      reapplyDesiredState();
    });
    video.addEventListener("playing", reapplyDesiredState);

    video.addEventListener("volumechange", () => {
      if (isYouTubeAdActive(video) || isHandlingOttAd) {
        return;
      }
      // During the brief post-ad transition, don't let a stale player mute state overwrite user's pre-ad mute preference
      if (Date.now() < postAdRestoreUntil && video.muted && !tabDesiredMuted) {
        try {
          video.muted = false;
        } catch (_) {
          // Ignore mute restore errors
        }
        return;
      }
      tabDesiredMuted = Boolean(video.muted);
      hasObservedNonAdMute = true;
    });

    video.addEventListener("ratechange", () => {
      if (isApplyingRate || isYouTubeAdActive(video) || isHandlingOttAd) {
        return;
      }
      const current = video.playbackRate;
      if (!Number.isFinite(current) || current <= 0) {
        return;
      }

      // On YouTube, sync external speed changes (e.g. native gear menu) when not right after load/ad
      if (IS_YOUTUBE) {
        const justLoaded = Date.now() - lastMediaLoadTime < 1200;
        if (Math.abs(current - 1.0) > 0.01 || (!justLoaded && Math.abs(tabDesiredRate - 1.0) > 0.01)) {
          if (current <= MAX_SPEED) {
            tabDesiredRate = clampSpeed(current);
          }
        }
      } else if (Math.abs(current - 1.0) > 0.01 && current <= MAX_SPEED) {
        tabDesiredRate = clampSpeed(current);
      }

      if (video === activeVideo && fabBtn) {
        updateUIReadout(tabDesiredRate);
      }
    });
  }

  function syncState() {
    rafSyncPending = false;

    if (!chrome.runtime?.id) {
      return;
    }

    const nextVideo = findPrimaryVideo();
    if (!nextVideo) {
      if (isHandlingOttAd) {
        restoreOttVideoAfterAd(null);
      }
      activeVideo = null;
      if (hostEl) {
        hostEl.style.display = "none";
      }
      closePopup();
      return;
    }

    if (nextVideo !== activeVideo) {
      if (isHandlingOttAd && adVideoRef && adVideoRef !== nextVideo) {
        restoreOttVideoAfterAd(adVideoRef, nextVideo);
      }
      activeVideo = nextVideo;
      customOffset = null;
      bindVideoListeners(activeVideo);
    }

    // Handle ad detection & fast-forwarding on JioHotstar / other OTT platforms
    let adRunning = false;
    if (IS_YOUTUBE) {
      adRunning = isYouTubeAdActive(activeVideo);
      if (!adRunning) {
        tabDesiredMuted = Boolean(activeVideo.muted);
        hasObservedNonAdMute = true;
      }
    } else if (isAdAutoSkipEnabled && detectOttAd(activeVideo)) {
      adRunning = true;
      if (!isHandlingOttAd) {
        preAdMuted = hasObservedNonAdMute ? tabDesiredMuted : false;
        isHandlingOttAd = true;
        adVideoRef = activeVideo;
      }
      try {
        if (!activeVideo.muted) {
          activeVideo.muted = true;
        }
      } catch (_) {
        // Ignore mute errors
      }
      applyMaxAdPlaybackRate(activeVideo);

      const skipBtn = findOttSkipButton(activeVideo);
      if (skipBtn) {
        triggerOttSkipClick(skipBtn);
      }
    } else {
      if (isHandlingOttAd) {
        restoreOttVideoAfterAd(activeVideo, nextVideo);
      } else {
        if (Date.now() < postAdRestoreUntil && hasObservedNonAdMute) {
          try {
            if (activeVideo.muted !== tabDesiredMuted) {
              activeVideo.muted = tabDesiredMuted;
            }
          } catch (_) {
            // Ignore mute restore errors
          }
        } else {
          tabDesiredMuted = Boolean(activeVideo.muted);
          hasObservedNonAdMute = true;
        }
      }
      if (Math.abs(activeVideo.playbackRate - tabDesiredRate) > 0.01) {
        applyPlaybackRateSafely(activeVideo, tabDesiredRate);
      }
    }

    if (!isSpeedUIEnabled) {
      if (hostEl) {
        hostEl.style.display = "none";
      }
      closePopup();
      return;
    }

    ensureUI();

    if (adRunning) {
      const adRate =
        Number.isFinite(activeVideo.playbackRate) && activeVideo.playbackRate > 1.0
          ? formatBadgeSpeed(activeVideo.playbackRate)
          : "AD";
      fabLabel.textContent = adRate === "16x" ? "16x" : "AD";
      fabBtn.classList.remove("custom-speed");
      fabBtn.classList.add("ad-active");
    } else {
      updateUIReadout(tabDesiredRate);
    }

    positionElements();
  }

  function scheduleSync() {
    if (rafSyncPending) {
      return;
    }
    rafSyncPending = true;
    requestAnimationFrame(syncState);
  }

  function init() {
    if (chrome.storage?.local) {
      chrome.storage.local.get(
        { enabled: true, speedControllerEnabled: true },
        (items) => {
          if (!chrome.runtime.lastError) {
            if (typeof items.enabled === "boolean") {
              isAdAutoSkipEnabled = items.enabled;
            }
            if (typeof items.speedControllerEnabled === "boolean") {
              isSpeedUIEnabled = items.speedControllerEnabled;
            }
          }
          scheduleSync();
        }
      );

      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local") {
          return;
        }
        if (changes.enabled) {
          isAdAutoSkipEnabled = Boolean(changes.enabled.newValue);
        }
        if (changes.speedControllerEnabled) {
          isSpeedUIEnabled = Boolean(changes.speedControllerEnabled.newValue);
        }
        scheduleSync();
      });
    }

    const observer = new MutationObserver(() => {
      scheduleSync();
    });

    const root = document.documentElement || document.body;
    if (root) {
      observer.observe(root, {
        childList: true,
        subtree: true
      });
    }

    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("scroll", scheduleSync, { passive: true });
    document.addEventListener("fullscreenchange", scheduleSync);
    document.addEventListener("webkitfullscreenchange", scheduleSync);
    document.addEventListener(
      "pointermove",
      (e) => {
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        if (activeVideo) {
          wakeUI();
        }
      },
      { passive: true }
    );

    setInterval(syncState, SYNC_INTERVAL_MS);
    scheduleSync();
  }

  init();
})();
