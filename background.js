"use strict";

const PROTOCOL_VERSION = "1.3";
const DETACH_DELAY_MS = 500;
const BANNER_SETTLE_DELAY_MS = 80;

const attachedTabs = new Set();
const detachTimers = new Map();
const tabQueues = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearDetachTimer(tabId) {
  const existingTimer = detachTimers.get(tabId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    detachTimers.delete(tabId);
  }
}

function enqueueTabTask(tabId, taskFn) {
  const previous = tabQueues.get(tabId) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(taskFn)
    .finally(() => {
      if (tabQueues.get(tabId) === next) {
        tabQueues.delete(tabId);
      }
    });
  tabQueues.set(tabId, next);
  return next;
}

function attachDebugger(tabId) {
  return new Promise((resolve) => {
    if (attachedTabs.has(tabId)) {
      resolve({ ok: true, alreadyAttached: true });
      return;
    }

    chrome.debugger.attach({ tabId }, PROTOCOL_VERSION, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        const message = err.message || "Failed to attach debugger";
        if (message.includes("Another debugger is already attached")) {
          // Could be left attached from before an MV3 service worker restart, or DevTools is open.
          resolve({ ok: false, error: message, maybeOwnDebugger: true });
          return;
        }
        resolve({ ok: false, error: message });
        return;
      }

      attachedTabs.add(tabId);
      resolve({ ok: true, alreadyAttached: false });
    });
  });
}

function sendDebuggerCommand(tabId, method, commandParams) {
  return new Promise((resolve) => {
    chrome.debugger.sendCommand({ tabId }, method, commandParams, (result) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, error: err.message || `Command ${method} failed` });
        return;
      }
      resolve({ ok: true, result });
    });
  });
}

function detachDebugger(tabId) {
  return new Promise((resolve) => {
    clearDetachTimer(tabId);

    if (!attachedTabs.has(tabId)) {
      resolve({ ok: true });
      return;
    }

    chrome.debugger.detach({ tabId }, () => {
      const err = chrome.runtime.lastError;
      attachedTabs.delete(tabId);
      if (err) {
        resolve({ ok: false, error: err.message });
        return;
      }
      resolve({ ok: true });
    });
  });
}

function scheduleDetach(tabId) {
  clearDetachTimer(tabId);
  const timerId = setTimeout(() => {
    detachTimers.delete(tabId);
    enqueueTabTask(tabId, () => detachDebugger(tabId));
  }, DETACH_DELAY_MS);
  detachTimers.set(tabId, timerId);
}

function getFreshSkipCoordinates(tabId, frameId) {
  return new Promise((resolve) => {
    const options = typeof frameId === "number" ? { frameId } : undefined;
    chrome.tabs.sendMessage(tabId, { action: "GET_SKIP_COORDS" }, options, (response) => {
      const err = chrome.runtime.lastError;
      if (err || !response) {
        resolve(null);
        return;
      }
      resolve(response);
    });
  });
}

async function performTrustedClick(tabId, frameId, initialX, initialY) {
  clearDetachTimer(tabId);

  const attachResult = await attachDebugger(tabId);
  if (!attachResult.ok && !attachResult.maybeOwnDebugger) {
    return attachResult;
  }

  let x = initialX;
  let y = initialY;

  // Attaching chrome.debugger opens the "debugging this browser" infobar,
  // which shifts the viewport vertically. Re-measure coordinates after layout settles.
  if (attachResult.ok && !attachResult.alreadyAttached) {
    await sleep(BANNER_SETTLE_DELAY_MS);
    const fresh = await getFreshSkipCoordinates(tabId, frameId);
    if (fresh) {
      if (!fresh.found) {
        scheduleDetach(tabId);
        return { ok: true, skipped: false, reason: "Skip button no longer visible" };
      }
      if (Number.isFinite(fresh.x) && Number.isFinite(fresh.y)) {
        x = fresh.x;
        y = fresh.y;
      }
    }
  }

  const moveResult = await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y
  });

  if (!moveResult.ok) {
    if (attachResult.maybeOwnDebugger) {
      // Another external debugger (e.g. Chrome DevTools) is attached to this tab.
      return { ok: false, error: attachResult.error };
    }
    if (moveResult.error && moveResult.error.includes("not attached")) {
      attachedTabs.delete(tabId);
      clearDetachTimer(tabId);
    } else {
      scheduleDetach(tabId);
    }
    return moveResult;
  }

  if (attachResult.maybeOwnDebugger) {
    attachedTabs.add(tabId);
  }

  const pressResult = await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1
  });

  if (!pressResult.ok) {
    if (pressResult.error && pressResult.error.includes("not attached")) {
      attachedTabs.delete(tabId);
      clearDetachTimer(tabId);
    } else {
      scheduleDetach(tabId);
    }
    return pressResult;
  }

  const releaseResult = await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1
  });

  scheduleDetach(tabId);

  if (!releaseResult.ok) {
    return releaseResult;
  }

  return { ok: true, x, y };
}

chrome.debugger.onDetach.addListener((source) => {
  if (source && typeof source.tabId === "number") {
    clearDetachTimer(source.tabId);
    attachedTabs.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearDetachTimer(tabId);
  attachedTabs.delete(tabId);
  tabQueues.delete(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get({ enabled: true, speedControllerEnabled: true }, (items) => {
    if (chrome.runtime.lastError) {
      return;
    }
    const updates = {};
    if (typeof items.enabled !== "boolean") {
      updates.enabled = true;
    }
    if (typeof items.speedControllerEnabled !== "boolean") {
      updates.speedControllerEnabled = true;
    }
    if (Object.keys(updates).length > 0) {
      chrome.storage.local.set(updates);
    }
  });

  chrome.tabs.query({}, (tabs) => {
    if (chrome.runtime.lastError || !Array.isArray(tabs)) {
      return;
    }
    for (const tab of tabs) {
      if (typeof tab.id !== "number" || typeof tab.url !== "string") {
        continue;
      }
      if (!tab.url.startsWith("http://") && !tab.url.startsWith("https://")) {
        continue;
      }

      chrome.scripting.executeScript(
        {
          target: { tabId: tab.id, allFrames: true },
          files: ["speed-controller.js"]
        },
        () => {
          void chrome.runtime.lastError;
        }
      );

      if (/^https?:\/\/([^/]+\.)?youtube\.com(\/|$)/i.test(tab.url)) {
        chrome.scripting.executeScript(
          {
            target: { tabId: tab.id },
            files: ["content.js"]
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      }
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.action !== "TRUSTED_CLICK") {
    return false;
  }

  const tabId = sender?.tab?.id;
  const frameId = sender?.frameId;
  const x = Number(message.x);
  const y = Number(message.y);

  if (typeof tabId !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    sendResponse({ ok: false, error: "Invalid tabId or coordinates" });
    return false;
  }

  enqueueTabTask(tabId, () => performTrustedClick(tabId, frameId, x, y))
    .then((result) => {
      sendResponse(result);
    })
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || "Unexpected error" });
    });

  return true;
});
