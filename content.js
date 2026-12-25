(() => {
  "use strict";

  if (window.__adFastForwarderInitialized) {
    return;
  }
  window.__adFastForwarderInitialized = true;

  const FALLBACK_INTERVAL_MS = 250;
  const CLICK_THROTTLE_MS = 800;
  const AD_PLAYBACK_RATE = 16.0;

  const SPECIFIC_SKIP_SELECTORS = [
    ".ytp-skip-ad-button",
    ".ytp-ad-skip-button",
    ".ytp-ad-skip-button-modern",
    '[id^="skip-button"] button',
    ".ytp-ad-skip-button-slot button",
    ".ytp-ad-skip-button-container button"
  ];
  const PLAYER_SKIP_SELECTORS = [
    ...SPECIFIC_SKIP_SELECTORS,
    'button[class*="skip"]'
  ];

  let isEnabled = true;
  let isHandlingAd = false;
  let originalMuted = false;
  let originalPlaybackRate = 1.0;
  let lastNonAdMuted = false;
  let hasObservedNonAdVideo = false;
  let activeVideo = null;
  let lastClickTime = 0;

  let observedPlayer = null;
  let playerObserver = null;
  let rootObserver = null;
  let fallbackIntervalId = null;
  let evaluationScheduled = false;

  function cleanup() {
    if (fallbackIntervalId !== null) {
      clearInterval(fallbackIntervalId);
      fallbackIntervalId = null;
    }
    if (playerObserver) {
      playerObserver.disconnect();
      playerObserver = null;
    }
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
    window.removeEventListener("yt-navigate-finish", scheduleEvaluation, true);
  }

  function isElementVisible(element) {
    if (!element || !element.isConnected) {
      return false;
    }

    const style = window.getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }

    if (element.offsetParent === null && style.position !== "fixed") {
      return false;
    }

    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isButtonClickable(button) {
    if (!isElementVisible(button)) {
      return false;
    }

    if (button.disabled || button.getAttribute("aria-disabled") === "true") {
      return false;
    }

    if (button.getAttribute("aria-hidden") === "true") {
      return false;
    }

    const style = window.getComputedStyle(button);
    if (style.pointerEvents === "none") {
      return false;
    }

    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;

    if (
      x < 0 ||
      y < 0 ||
      x > window.innerWidth ||
      y > window.innerHeight
    ) {
      return false;
    }

    const topElement = document.elementFromPoint(x, y);
    if (
      topElement &&
      !button.contains(topElement) &&
      !topElement.contains(button)
    ) {
      return false;
    }

    return true;
  }

  function isAdPlaying(player) {
    if (!player) {
      return false;
    }

    if (
      player.classList.contains("ad-showing") ||
      player.classList.contains("ad-interrupting")
    ) {
      return true;
    }

    const overlay = player.querySelector(".ytp-ad-player-overlay");
    return isElementVisible(overlay);
  }

  function getActivePlayer() {
    const players = Array.from(document.querySelectorAll(".html5-video-player"));
    if (players.length === 0) {
      return null;
    }

    // 1. Prefer any player actively showing an ad.
    const adPlayer = players.find((p) => isAdPlaying(p));
    if (adPlayer) {
      return adPlayer;
    }

    // 2. Prefer the main watch player (#movie_player) if visible.
    const moviePlayer = document.getElementById("movie_player");
    if (moviePlayer && moviePlayer.classList.contains("html5-video-player") && isElementVisible(moviePlayer)) {
      return moviePlayer;
    }

    // 3. Fallback to the first visible player.
    return players.find((p) => isElementVisible(p)) || players[0];
  }

  function getPlayerAndVideo() {
    const player = getActivePlayer();
    if (!player) {
      return { player: null, video: null };
    }
    const video =
      player.querySelector("video.html5-main-video") ||
      player.querySelector("video");
    return { player, video };
  }

  function restoreVideoState(videoOverride) {
    const targetVideo = videoOverride || activeVideo;
    if (!isHandlingAd) {
      return;
    }

    if (targetVideo && targetVideo.isConnected) {
      try {
        targetVideo.muted = typeof originalMuted === "boolean" ? originalMuted : false;
      } catch (_) {
        // Ignore media property errors during player teardown
      }

      try {
        const restoredRate =
          Number.isFinite(originalPlaybackRate) &&
          originalPlaybackRate > 0 &&
          originalPlaybackRate !== AD_PLAYBACK_RATE
            ? originalPlaybackRate
            : 1.0;
        targetVideo.playbackRate = restoredRate;
      } catch (_) {
        // Ignore playbackRate errors during player teardown
      }
    }

    isHandlingAd = false;
    originalMuted = false;
    originalPlaybackRate = 1.0;
    activeVideo = null;
  }

  function findClickableSkipButton(player) {
    if (player) {
      for (const selector of PLAYER_SKIP_SELECTORS) {
        const candidates = player.querySelectorAll(selector);
        for (const button of candidates) {
          if (isButtonClickable(button)) {
            return button;
          }
        }
      }
    }

    // Fallback to document-level search only with strict ad-skip selectors.
    for (const selector of SPECIFIC_SKIP_SELECTORS) {
      const candidates = document.querySelectorAll(selector);
      for (const button of candidates) {
        if (isButtonClickable(button)) {
          return button;
        }
      }
    }

    return null;
  }

  function getButtonCenterCoords(button) {
    const rect = button.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2
    };
  }

  function sendTrustedClick(button) {
    const now = Date.now();
    if (now - lastClickTime < CLICK_THROTTLE_MS) {
      return;
    }

    if (!chrome.runtime?.id) {
      return;
    }

    const { x, y } = getButtonCenterCoords(button);
    lastClickTime = now;

    try {
      chrome.runtime.sendMessage({ action: "TRUSTED_CLICK", x, y }, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          console.debug("[Ad Fast-Forwarder] Message notice:", err.message);
          return;
        }
        if (response && response.ok === false && response.error) {
          console.debug("[Ad Fast-Forwarder] Trusted click skipped:", response.error);
        }
      });
    } catch (_) {
      // Extension context may have been invalidated after reload
    }
  }

  function handleActiveAd(player, video) {
    if (video) {
      if (!isHandlingAd) {
        originalMuted = hasObservedNonAdVideo ? lastNonAdMuted : false;
        const currentRate = video.playbackRate;
        originalPlaybackRate =
          Number.isFinite(currentRate) &&
          currentRate > 0 &&
          currentRate !== AD_PLAYBACK_RATE
            ? currentRate
            : 1.0;
        activeVideo = video;
        isHandlingAd = true;
      } else if (activeVideo !== video) {
        activeVideo = video;
      }

      try {
        if (!video.muted) {
          video.muted = true;
        }
      } catch (_) {
        // Ignore if video is not ready
      }

      try {
        if (video.playbackRate !== AD_PLAYBACK_RATE) {
          video.playbackRate = AD_PLAYBACK_RATE;
        }
      } catch (_) {
        // Ignore if playbackRate cannot be changed yet
      }

      if (Number.isFinite(video.duration) && video.duration > 0) {
        const targetTime = Math.max(0, video.duration - 0.1);
        if (video.currentTime < targetTime) {
          try {
            video.currentTime = targetTime;
          } catch (_) {
            // Ignore seek errors before metadata/seekable ranges stabilize
          }
        }
      }
    }

    const skipButton = findClickableSkipButton(player);
    if (skipButton) {
      sendTrustedClick(skipButton);
    }
  }

  function attachPlayerObserver(player) {
    if (observedPlayer === player) {
      return;
    }

    if (playerObserver) {
      playerObserver.disconnect();
      playerObserver = null;
    }

    observedPlayer = player;
    if (!player) {
      return;
    }

    playerObserver = new MutationObserver(() => {
      scheduleEvaluation();
    });

    playerObserver.observe(player, {
      attributes: true,
      attributeFilter: ["class", "style"],
      childList: true,
      subtree: true
    });
  }

  function evaluatePlayerState() {
    evaluationScheduled = false;

    if (!chrome.runtime?.id) {
      cleanup();
      return;
    }

    const { player, video } = getPlayerAndVideo();
    attachPlayerObserver(player);

    if (!isEnabled) {
      if (isHandlingAd) {
        restoreVideoState(video);
      }
      return;
    }

    if (isAdPlaying(player)) {
      handleActiveAd(player, video);
    } else {
      if (isHandlingAd) {
        restoreVideoState(video);
      }
      if (video && video.isConnected) {
        lastNonAdMuted = Boolean(video.muted);
        hasObservedNonAdVideo = true;
      }
    }
  }

  function scheduleEvaluation() {
    if (evaluationScheduled) {
      return;
    }
    evaluationScheduled = true;
    queueMicrotask(evaluatePlayerState);
  }

  function initMessageListener() {
    if (!chrome.runtime?.onMessage) {
      return;
    }

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.action !== "GET_SKIP_COORDS") {
        return false;
      }

      const player = getActivePlayer();
      const skipButton = findClickableSkipButton(player);
      if (!skipButton) {
        sendResponse({ found: false });
        return false;
      }

      const { x, y } = getButtonCenterCoords(skipButton);
      sendResponse({ found: true, x, y });
      return false;
    });
  }

  function initObservers() {
    if (rootObserver) {
      rootObserver.disconnect();
    }

    const rootTarget = document.body || document.documentElement;
    if (rootTarget) {
      rootObserver = new MutationObserver(() => {
        if (!observedPlayer || !observedPlayer.isConnected) {
          scheduleEvaluation();
        }
      });

      rootObserver.observe(rootTarget, {
        childList: true,
        subtree: true
      });
    }

    window.addEventListener("yt-navigate-finish", scheduleEvaluation, true);
    fallbackIntervalId = setInterval(evaluatePlayerState, FALLBACK_INTERVAL_MS);
    evaluatePlayerState();
  }

  function initSettings() {
    if (chrome.storage?.local) {
      chrome.storage.local.get({ enabled: true }, (items) => {
        if (!chrome.runtime.lastError && typeof items.enabled === "boolean") {
          isEnabled = items.enabled;
        }
        evaluatePlayerState();
      });

      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes.enabled) {
          return;
        }
        isEnabled = Boolean(changes.enabled.newValue);
        evaluatePlayerState();
      });
    }
  }

  initMessageListener();
  initSettings();
  initObservers();
})();
