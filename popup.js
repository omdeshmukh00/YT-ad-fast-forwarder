"use strict";

const adToggleSwitch = document.getElementById("adToggleSwitch");
const adStatusDot = document.getElementById("adStatusDot");
const adStatusText = document.getElementById("adStatusText");

const speedToggleSwitch = document.getElementById("speedToggleSwitch");
const speedStatusDot = document.getElementById("speedStatusDot");
const speedStatusText = document.getElementById("speedStatusText");

function renderAdState(enabled) {
  adToggleSwitch.checked = enabled;
  adStatusDot.classList.toggle("active", enabled);
  adStatusText.textContent = enabled
    ? "Active on YouTube & OTT sites"
    : "Disabled";
}

function renderSpeedState(enabled) {
  speedToggleSwitch.checked = enabled;
  speedStatusDot.classList.toggle("active", enabled);
  speedStatusText.textContent = enabled ? "Active on all video sites" : "Disabled";
}

chrome.storage.local.get(
  { enabled: true, speedControllerEnabled: true },
  (items) => {
    if (chrome.runtime.lastError) {
      renderAdState(true);
      renderSpeedState(true);
      return;
    }
    renderAdState(Boolean(items.enabled));
    renderSpeedState(Boolean(items.speedControllerEnabled));
  }
);

adToggleSwitch.addEventListener("change", () => {
  const enabled = adToggleSwitch.checked;
  renderAdState(enabled);
  chrome.storage.local.set({ enabled }, () => {
    void chrome.runtime.lastError;
  });
});

speedToggleSwitch.addEventListener("change", () => {
  const speedControllerEnabled = speedToggleSwitch.checked;
  renderSpeedState(speedControllerEnabled);
  chrome.storage.local.set({ speedControllerEnabled }, () => {
    void chrome.runtime.lastError;
  });
});
