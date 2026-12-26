/**
 * 设置桥（隔离环境）：双向同步 chrome.storage 与 MAIN world，透传图标 URL，
 * 并在 B 站动态页（t.bilibili.com）中转后台抖音主播开播监控状态。
 */
(() => {
  'use strict';

  const EV_SETTING = 'bLiveMaxQuality:setting';
  const EV_AUDIO_SYNC = 'bBiliAudio:sync';
  const EV_AUDIO_SAVE = 'bBiliAudio:save';
  const EV_REQ_SYNC = 'bBiliAudio:requestSync';
  const EV_DY_RADAR_SYNC = 'bDyRadar:sync';
  const EV_DY_RADAR_REQ = 'bDyRadar:request';

  const isBiliDyn = location.hostname === 't.bilibili.com' && window.top === window;

  let mascotUrl = '';
  try { mascotUrl = chrome.runtime.getURL('icons/mascot.jpg'); } catch {}

  const sendSetting = (enabled) =>
    window.dispatchEvent(new CustomEvent(EV_SETTING, { detail: { enabled: !!enabled, mascotUrl } }));

  const sendAudio = (audioOutput) =>
    window.dispatchEvent(new CustomEvent(EV_AUDIO_SYNC, { detail: { audioOutput: audioOutput || null } }));

  const sendDyRadar = (cache) => {
    if (!isBiliDyn) return;
    window.dispatchEvent(new CustomEvent(EV_DY_RADAR_SYNC, { detail: { items: (cache && cache.items) || [] } }));
  };

  const fetchDyRadar = (force = false) => {
    if (!isBiliDyn) return;
    try {
      chrome.runtime.sendMessage({ type: 'dyLive:get', force: !!force }, (res) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        if (res && res.ok && res.cache) sendDyRadar(res.cache);
      });
    } catch {}
  };

  const syncAll = () => {
    try {
      chrome.storage.local.get({ enabled: true, audioOutput: null, dyLiveCache: null }, (d) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        sendSetting(d.enabled !== false);
        sendAudio(d.audioOutput || null);
        if (isBiliDyn) {
          if (d.dyLiveCache) sendDyRadar(d.dyLiveCache);
          fetchDyRadar(false);
        }
      });
    } catch {}
  };

  window.addEventListener(EV_REQ_SYNC, syncAll);
  if (isBiliDyn) {
    window.addEventListener(EV_DY_RADAR_REQ, (e) => {
      fetchDyRadar(!!(e && e.detail && e.detail.force));
    });
  }

  window.addEventListener(EV_AUDIO_SAVE, (e) => {
    try {
      const detail = e && e.detail;
      if (detail && 'audioOutput' in detail) {
        chrome.storage.local.set({ audioOutput: detail.audioOutput || null });
      }
    } catch {}
  });

  try {
    syncAll();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if ('enabled' in changes) sendSetting(changes.enabled.newValue !== false);
      if ('audioOutput' in changes) sendAudio(changes.audioOutput.newValue || null);
      if (isBiliDyn && 'dyLiveCache' in changes) sendDyRadar(changes.dyLiveCache.newValue);
    });
  } catch {}
})();
