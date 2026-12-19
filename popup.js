"use strict";

const toggleSwitch = document.getElementById("toggleSwitch");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");

function renderState(enabled) {
  toggleSwitch.checked = enabled;
  statusDot.classList.toggle("active", enabled);
  statusText.textContent = enabled ? "Enabled on YouTube" : "Disabled";
}

chrome.storage.local.get({ enabled: true }, (items) => {
  if (chrome.runtime.lastError) {
    renderState(true);
    return;
  }
  renderState(Boolean(items.enabled));
});

toggleSwitch.addEventListener("change", () => {
  const enabled = toggleSwitch.checked;
  renderState(enabled);
  chrome.storage.local.set({ enabled }, () => {
    void chrome.runtime.lastError;
  });
});
