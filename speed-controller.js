(() => {
  "use strict";

  if (window.__universalSpeedControllerInitialized) {
    return;
  }
  window.__universalSpeedControllerInitialized = true;

  const MIN_SPEED = 0.25;
  const MAX_SPEED = 4.0;
  const STEP_SPEED = 0.05;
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

  let isFeatureEnabled = true;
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

  // Custom dragged position relative to the active video rect (null = default corner)
  let customOffset = null;
  let dragState = null;

  const desiredRates = new WeakMap();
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
    if (!video || !video.closest) {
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

  function isElementVisible(el) {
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
    return rect.width >= MIN_VIDEO_WIDTH && rect.height >= MIN_VIDEO_HEIGHT;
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

  function isPointInRect(x, y, rect) {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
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

  function findPrimaryVideo() {
    const allVideos = collectAllVideos(document);
    const candidates = [];

    for (const video of allVideos) {
      if (!isElementVisible(video)) {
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

    // Drag & click handling on floating circular button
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
      const current = getCurrentDisplaySpeed();
      applySpeedToActiveVideo(clampSpeed(current - STEP_SPEED));
    });

    plusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const current = getCurrentDisplaySpeed();
      applySpeedToActiveVideo(clampSpeed(current + STEP_SPEED));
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

  function getCurrentDisplaySpeed() {
    if (!activeVideo) {
      return 1.0;
    }
    const stored = desiredRates.get(activeVideo);
    if (typeof stored === "number" && Number.isFinite(stored)) {
      return stored;
    }
    return Number.isFinite(activeVideo.playbackRate) && activeVideo.playbackRate > 0
      ? activeVideo.playbackRate
      : 1.0;
  }

  function updateUIReadout(rate) {
    if (!fabBtn || !popupEl) {
      return;
    }

    const clamped = Math.min(MAX_SPEED, Math.max(MIN_SPEED, rate));
    fabLabel.textContent = formatBadgeSpeed(rate);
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
    if (!activeVideo || !activeVideo.isConnected) {
      return;
    }

    desiredRates.set(activeVideo, clamped);

    if (!isYouTubeAdActive(activeVideo)) {
      isApplyingRate = true;
      try {
        if ("preservesPitch" in activeVideo) {
          activeVideo.preservesPitch = true;
        }
        activeVideo.playbackRate = clamped;
      } catch (_) {
        // Ignore playbackRate errors on unready media
      } finally {
        isApplyingRate = false;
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
    updateUIReadout(getCurrentDisplaySpeed());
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
    hostEl.style.display = "block";

    const fabSize = 44;
    let fabLeft;
    let fabTop;

    if (customOffset) {
      fabLeft = rect.left + customOffset.x;
      fabTop = rect.top + customOffset.y;
    } else {
      // Position below typical top-right OTT headers (e.g. Hotstar Quality/Subtitles)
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

      // Prefer opening below and aligned to the right edge of the circular button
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

    const reapplyIfNeeded = () => {
      if (!isFeatureEnabled || isYouTubeAdActive(video)) {
        return;
      }
      const desired = desiredRates.get(video);
      if (typeof desired === "number" && Math.abs(video.playbackRate - desired) > 0.01) {
        isApplyingRate = true;
        try {
          video.playbackRate = desired;
        } catch (_) {
          // Ignore unready state
        } finally {
          isApplyingRate = false;
        }
      }
    };

    video.addEventListener("loadedmetadata", reapplyIfNeeded);
    video.addEventListener("playing", reapplyIfNeeded);

    video.addEventListener("ratechange", () => {
      if (isApplyingRate || isYouTubeAdActive(video)) {
        return;
      }
      const current = video.playbackRate;
      if (Number.isFinite(current) && current > 0) {
        // If an external site control changed playbackRate to a non-default speed, sync it;
        // if it reset to 1.0 when user didn't pick 1.0, keep readout synced if user changed via native UI.
        if (Math.abs(current - 1.0) > 0.01) {
          desiredRates.set(video, current);
        }
        if (video === activeVideo) {
          updateUIReadout(getCurrentDisplaySpeed());
        }
      }
    });
  }

  function syncState() {
    rafSyncPending = false;

    if (!chrome.runtime?.id) {
      return;
    }

    if (!isFeatureEnabled) {
      if (hostEl) {
        hostEl.style.display = "none";
      }
      closePopup();
      return;
    }

    const nextVideo = findPrimaryVideo();
    if (!nextVideo) {
      activeVideo = null;
      if (hostEl) {
        hostEl.style.display = "none";
      }
      closePopup();
      return;
    }

    if (nextVideo !== activeVideo) {
      activeVideo = nextVideo;
      customOffset = null;
      bindVideoListeners(activeVideo);
    }

    ensureUI();

    if (isYouTubeAdActive(activeVideo)) {
      fabLabel.textContent = "AD";
      fabBtn.classList.remove("custom-speed");
    } else {
      updateUIReadout(getCurrentDisplaySpeed());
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
      chrome.storage.local.get({ speedControllerEnabled: true }, (items) => {
        if (!chrome.runtime.lastError && typeof items.speedControllerEnabled === "boolean") {
          isFeatureEnabled = items.speedControllerEnabled;
        }
        scheduleSync();
      });

      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes.speedControllerEnabled) {
          return;
        }
        isFeatureEnabled = Boolean(changes.speedControllerEnabled.newValue);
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

    setInterval(syncState, 750);
    scheduleSync();
  }

  init();
})();
