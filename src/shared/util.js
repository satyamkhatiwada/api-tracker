// Shared helpers used by the service worker, dashboard, popup and offscreen document.

export const uid = (prefix = '') =>
  prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: SETTINGS_VERSION,
  autoTrack: true, // start tracking automatically on every website you visit
  excludeHosts: '', // one per line: never auto-track these sites (and their subdomains)
  keepMediaOnClear: false, // Clear keeps screenshots and video when on
  keepAutoSessions: 30, // how many automatic sessions to keep before the oldest are deleted
  screenshotOnAction: false, // capture the visible tab after every click / submit / change
  captureBodies: true, // read request + response bodies
  captureConsole: true, // capture console.* and uncaught errors
  maxBodyKB: 1024, // bodies larger than this are truncated
  actionWindowMs: 2000, // calls started this long after a UI action are linked to it
  ignorePatterns: '', // one per line: substring or /regex/
  maskSecretsOnExport: true, // hide auth headers, tokens and passwords in exports
  screenshotQuality: 70, // JPEG quality 1-100
});

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

/** Upgrades settings saved by older versions. */
export async function migrateSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings || (settings.settingsVersion || 1) >= SETTINGS_VERSION) return;
  // v2: screenshots became opt-in, auto-tracking was added.
  settings.screenshotOnAction = false;
  settings.settingsVersion = SETTINGS_VERSION;
  await chrome.storage.local.set({ settings });
}

/** The subset of settings the page-world script needs. */
export function pageConfig(s) {
  return {
    captureBodies: !!s.captureBodies,
    captureConsole: !!s.captureConsole,
    maxBodySize: Math.max(1, Number(s.maxBodyKB) || 1024) * 1024,
    actionWindowMs: Math.max(0, Number(s.actionWindowMs) || 0),
    ignorePatterns: String(s.ignorePatterns || '')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean),
  };
}
