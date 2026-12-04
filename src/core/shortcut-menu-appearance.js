'use strict';

const MIN_SHORTCUT_MENU_TRANSPARENCY = 5;
const MAX_SHORTCUT_MENU_TRANSPARENCY = 35;
const DEFAULT_SHORTCUT_MENU_TRANSPARENCY = 12;

function normalizeShortcutMenuTransparency(
  value,
  fallback = DEFAULT_SHORTCUT_MENU_TRANSPARENCY
) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const rounded = Math.round(numeric);
  if (rounded < MIN_SHORTCUT_MENU_TRANSPARENCY || rounded > MAX_SHORTCUT_MENU_TRANSPARENCY) {
    return fallback;
  }
  return rounded;
}

function shortcutMenuOpacityFromTransparency(value) {
  const transparency = normalizeShortcutMenuTransparency(value);
  return Number(((100 - transparency) / 100).toFixed(2));
}

module.exports = {
  DEFAULT_SHORTCUT_MENU_TRANSPARENCY,
  MAX_SHORTCUT_MENU_TRANSPARENCY,
  MIN_SHORTCUT_MENU_TRANSPARENCY,
  normalizeShortcutMenuTransparency,
  shortcutMenuOpacityFromTransparency,
};
