'use strict';

importScripts('column-widths.js');

const resetWidthsMenuId = 'reset-column-widths';

chrome.runtime.onInstalled.addListener(() => {
  const item = { title: chrome.i18n.getMessage('resetWidths'), contexts: ['action'] };
  chrome.contextMenus.update(resetWidthsMenuId, item, () => {
    if (!chrome.runtime.lastError) return;
    chrome.contextMenus.create({ id: resetWidthsMenuId, ...item }, () => {
      const error = chrome.runtime.lastError;
      if (error) console.warn('Telegram Ads Wider could not add the reset menu item.', error.message);
    });
  });
});

async function handleMenuClick({ menuItemId }) {
  if (menuItemId !== resetWidthsMenuId) return;

  try {
    const storage = chrome.storage.local;
    const keys = Object.keys(await storage.get(null)).filter((key) => key.startsWith(columnWidthPrefix));
    if (keys.length) await storage.remove(keys);
  } catch (error) {
    console.warn('Telegram Ads Wider could not reset column widths.', error);
  }
}

chrome.contextMenus.onClicked.addListener(handleMenuClick);
