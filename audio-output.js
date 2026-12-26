/**
 * 全站音频输出设备切换引擎（MAIN world，兼容 B站 & 抖音）。
 * 通过 HTMLMediaElement.setSinkId 与 AudioContext.setSinkId（含抖音 playerActxs 池）
 * 统一路由页面、Shadow DOM 及同源 iframe 内的媒体输出，并跨站共享设备名记忆。
 */
(() => {
  'use strict';
  if (window.__biliAudioOutput) return;

  const isDouyin = /(?:^|\.)douyin\.com$/i.test(location.hostname);
  const TAG = isDouyin ? '[抖音音频切换]' : '[B站音频切换]';
  const COLOR = isDouyin ? '#fe2c55' : '#00aeec';
  const log = (...a) => console.log('%c' + TAG, `color:${COLOR};font-weight:bold`, ...a);

  const EV_SYNC = 'bBiliAudio:sync';
  const EV_SAVE = 'bBiliAudio:save';
  const EV_REQ = 'bBiliAudio:requestSync';
  const ORIGIN = location.origin;

  const listeners = new Set();
  const trackedMedia = new Set();
  const trackedContexts = new Set();

  let currentPref = null;
  let cachedDevices = [];
  let defaultDeviceLabel = '';
  let permissionUnlocked = false;
  let appliedSinkId = '';
  let applyState = 'default';
  let applyMessage = '';
  let applySeq = 0;
  let applyTimer = null;

  const hasSetSinkId = () =>
    typeof HTMLMediaElement !== 'undefined' &&
    typeof HTMLMediaElement.prototype.setSinkId === 'function';

  const normalizeLabel = (s) =>
    String(s || '')
      .replace(/^\s*(?:默认|Default|通讯|Communications)\s*[-–—:]\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  const clonePref = (p) => p ? {
    isDefault: !!p.isDefault,
    label: p.label || '',
    normLabel: p.normLabel || normalizeLabel(p.label || ''),
    ids: Object.assign({}, p.ids || {}),
    updatedAt: p.updatedAt || Date.now(),
  } : null;

  const savePref = (p) => {
    currentPref = clonePref(p);
    window.dispatchEvent(new CustomEvent(EV_SAVE, { detail: { audioOutput: currentPref } }));
  };

  const emitChange = () => {
    const snap = getState();
    for (const fn of listeners) { try { fn(snap); } catch {} }
  };

  /* ------------------- 1. 媒体元素与 AudioContext 追踪 ------------------- */

  const trackMedia = (el) => {
    if (!(el instanceof HTMLMediaElement)) return;
    trackedMedia.add(el);
    applySinkToMedia(el, appliedSinkId);
  };

  function collectMediaElements() {
    const found = new Set();
    const walkRoot = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const el of root.querySelectorAll('video,audio')) found.add(el);
      // 仅检查可能内嵌 Shadow DOM 的自定义媒体组件，避免全页 querySelectorAll('*') 遍历开销
      for (const node of root.querySelectorAll('bwp-video,bili-player')) {
        if (node.shadowRoot) walkRoot(node.shadowRoot);
      }
    };
    const walkDoc = (doc, depth) => {
      if (!doc || depth > 2) return;
      walkRoot(doc);
      if (doc.querySelectorAll) {
        for (const f of doc.querySelectorAll('iframe')) {
          try { if (f.contentDocument) walkDoc(f.contentDocument, depth + 1); } catch {}
        }
      }
    };
    try { walkDoc(document, 0); } catch {}

    for (const el of trackedMedia) {
      if (el && (el.isConnected || (!el.paused && !el.ended))) found.add(el);
      else trackedMedia.delete(el);
    }
    return found;
  }

  // 兜底采集抖音播放器维护的全局 AudioContext 池（window.playerActxs.all[id].ctx）
  function collectExternalContexts() {
    const all = window.playerActxs && window.playerActxs.all;
    if (!all || typeof all !== 'object') return;
    for (const entry of Object.values(all)) {
      const ctx = entry && entry.ctx;
      if (ctx && typeof ctx.setSinkId === 'function' && ctx.state !== 'closed') {
        trackedContexts.add(ctx);
      }
    }
  }

  async function applySinkToMedia(el, sinkId) {
    if (!el || typeof el.setSinkId !== 'function') return true;
    const target = sinkId || '';
    if (el.sinkId === target) return true;
    try { await el.setSinkId(target); return true; }
    catch (e) { return !(e && e.name === 'NotFoundError'); }
  }

  async function applySinkToCtx(ctx, sinkId) {
    if (!ctx || ctx.state === 'closed') { trackedContexts.delete(ctx); return true; }
    if (typeof ctx.setSinkId !== 'function') return true;
    const target = sinkId || '';
    if ((typeof ctx.sinkId === 'string' ? ctx.sinkId : '') === target) return true;
    try { await ctx.setSinkId(target); return true; }
    catch (e) { return !(e && e.name === 'NotFoundError'); }
  }

  async function applySinkToAll(sinkId) {
    appliedSinkId = sinkId || '';
    if (!hasSetSinkId()) return true;
    collectExternalContexts();
    const tasks = [];
    for (const el of collectMediaElements()) {
      trackedMedia.add(el);
      tasks.push(applySinkToMedia(el, appliedSinkId));
    }
    for (const ctx of Array.from(trackedContexts)) {
      tasks.push(applySinkToCtx(ctx, appliedSinkId));
    }
    const results = await Promise.all(tasks);
    return results.every(Boolean);
  }

  const scheduleReapply = () => {
    if (!appliedSinkId || applyTimer) return;
    applyTimer = setTimeout(() => { applyTimer = null; applySinkToAll(appliedSinkId); }, 180);
  };

  function installMediaHooks() {
    if (!hasSetSinkId()) return;

    try {
      const origPlay = HTMLMediaElement.prototype.play;
      if (typeof origPlay === 'function') {
        HTMLMediaElement.prototype.play = function (...args) {
          trackedMedia.add(this);
          if (appliedSinkId && this.sinkId !== appliedSinkId) applySinkToMedia(this, appliedSinkId);
          return origPlay.apply(this, args);
        };
      }
    } catch {}

    const onMedia = (e) => {
      const t = e && e.target;
      if (t instanceof HTMLMediaElement) {
        trackedMedia.add(t);
        if (appliedSinkId && t.sinkId !== appliedSinkId) applySinkToMedia(t, appliedSinkId);
      }
    };
    window.addEventListener('play', onMedia, true);
    window.addEventListener('loadedmetadata', onMedia, true);

    for (const name of ['AudioContext', 'webkitAudioContext']) {
      const Orig = window[name];
      if (typeof Orig !== 'function') continue;
      try {
        const Wrapped = new Proxy(Orig, {
          construct(target, args, newTarget) {
            const inst = Reflect.construct(target, args, newTarget);
            trackedContexts.add(inst);
            if (appliedSinkId) applySinkToCtx(inst, appliedSinkId);
            return inst;
          },
        });
        Object.defineProperty(window, name, { value: Wrapped, writable: true, configurable: true });
      } catch {}
    }

    const installObs = () => {
      const target = document.documentElement;
      if (!target) { setTimeout(installObs, 50); return; }
      new MutationObserver((muts) => {
        if (!appliedSinkId) return;
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (!n || n.nodeType !== 1) continue;
            if (n.tagName === 'VIDEO' || n.tagName === 'AUDIO') trackMedia(n);
            else if (n.querySelector && n.querySelector('video,audio')) scheduleReapply();
          }
        }
      }).observe(target, { childList: true, subtree: true });
    };
    installObs();

    // 低频兜底：绝大多数节点已被 play/loadedmetadata/MutationObserver 实时接管；后台标签页跳过省电
    setInterval(() => {
      if (appliedSinkId && !document.hidden) applySinkToAll(appliedSinkId);
    }, 10000);
  }

  /* ------------------- 2. 设备枚举与跨站匹配 ------------------- */

  async function refreshDevices() {
    if (!hasSetSinkId()) {
      applyState = 'unsupported';
      applyMessage = '当前浏览器不支持切换网页音频输出设备';
      emitChange();
      return [];
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      applyState = 'unsupported';
      applyMessage = '当前页面环境不支持读取音频设备（需 HTTPS）';
      emitChange();
      return [];
    }
    try {
      const outputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      const defItem = outputs.find((d) => d.deviceId === 'default');
      defaultDeviceLabel = defItem && defItem.label ? normalizeLabel(defItem.label) : '';

      const seen = new Set();
      const list = [];
      for (const d of outputs) {
        if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications' || !d.label || seen.has(d.deviceId)) continue;
        seen.add(d.deviceId);
        list.push({ deviceId: d.deviceId, groupId: d.groupId || '', label: d.label, normLabel: normalizeLabel(d.label) });
      }
      if (!list.length && defItem && defItem.label) {
        list.push({ deviceId: 'default', groupId: defItem.groupId || '', label: defaultDeviceLabel || defItem.label, normLabel: defaultDeviceLabel });
      }
      cachedDevices = list;
      permissionUnlocked = outputs.some((d) => d.label && d.label.trim() !== '');
      return list;
    } catch (e) {
      log('枚举音频设备失败：', e);
      return cachedDevices;
    }
  }

  function matchDevice(pref, devices) {
    if (!pref || pref.isDefault) return null;
    const list = devices || cachedDevices;
    if (!list.length) return null;
    const savedId = pref.ids && pref.ids[ORIGIN];
    const targetNorm = pref.normLabel || normalizeLabel(pref.label);
    return (savedId && list.find((d) => d.deviceId === savedId))
      || (pref.label && list.find((d) => d.label === pref.label))
      || (targetNorm && list.find((d) => d.normLabel === targetNorm))
      || null;
  }

  async function syncApplyPreference(writeBack = true) {
    const seq = ++applySeq;
    if (!hasSetSinkId()) {
      applyState = 'unsupported';
      applyMessage = '当前浏览器不支持 setSinkId';
      emitChange();
      return;
    }
    await refreshDevices();
    if (seq !== applySeq) return;

    if (!currentPref || currentPref.isDefault) {
      await applySinkToAll('');
      if (seq !== applySeq) return;
      applyState = 'default';
      applyMessage = defaultDeviceLabel ? `当前：跟随系统默认（${defaultDeviceLabel}）` : '当前：跟随系统默认';
      emitChange();
      return;
    }

    if (!permissionUnlocked) {
      const savedId = currentPref.ids && currentPref.ids[ORIGIN];
      if (savedId && await applySinkToAll(savedId)) {
        if (seq !== applySeq) return;
        applyState = 'applied';
        applyMessage = `✓ 已输出到：${currentPref.label}`;
        emitChange();
        return;
      }
      await applySinkToAll('');
      if (seq !== applySeq) return;
      applyState = 'need_permission';
      applyMessage = `已记忆「${currentPref.label}」，点下方授权即可在此页面生效`;
      emitChange();
      return;
    }

    const matched = matchDevice(currentPref, cachedDevices);
    if (!matched) {
      await applySinkToAll('');
      if (seq !== applySeq) return;
      applyState = 'offline';
      applyMessage = `记忆设备「${currentPref.label}」未连接，暂用系统默认`;
      emitChange();
      return;
    }

    if (writeBack && (!currentPref.ids || currentPref.ids[ORIGIN] !== matched.deviceId)) {
      const updated = clonePref(currentPref);
      updated.ids[ORIGIN] = matched.deviceId;
      savePref(updated);
    }

    const ok = await applySinkToAll(matched.deviceId);
    if (seq !== applySeq) return;
    if (ok) {
      applyState = 'applied';
      applyMessage = `✓ 已输出到：${matched.label}`;
      log(`已切换输出 → ${matched.label}`);
    } else {
      applyState = 'error';
      applyMessage = `切换到「${matched.label}」失败，已回退默认`;
      await applySinkToAll('');
    }
    emitChange();
  }

  /* ------------------- 3. 用户交互接口 ------------------- */

  async function selectViaNativePicker() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.selectAudioOutput !== 'function') {
      return { ok: false, message: '当前浏览器不支持原生输出设备选择器' };
    }
    try {
      const dev = await navigator.mediaDevices.selectAudioOutput();
      if (!dev || !dev.deviceId) return { ok: false, message: '未选择设备' };
      const label = dev.label || '已选输出设备';
      savePref({ isDefault: dev.deviceId === 'default', label, normLabel: normalizeLabel(label), ids: { [ORIGIN]: dev.deviceId }, updatedAt: Date.now() });
      await syncApplyPreference(false);
      return { ok: true, message: `✓ 已输出到：${label}` };
    } catch (e) {
      return { ok: false, message: e && e.name === 'NotAllowedError' ? '已取消选择输出设备' : `选择设备失败：${(e && e.message) || e}` };
    }
  }

  async function requestPermission() {
    const md = navigator.mediaDevices;
    if (!md) return { ok: false, message: '当前页面不支持音频设备接口' };
    if (typeof md.getUserMedia === 'function') {
      try {
        const stream = await md.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
        await syncApplyPreference(true);
        return { ok: true, message: cachedDevices.length ? `已读取 ${cachedDevices.length} 个输出设备` : '已授权，但未检测到额外输出设备' };
      } catch (e) {
        const name = (e && e.name) || '';
        if (/NotFound|DevicesNotFound/.test(name) && typeof md.selectAudioOutput === 'function') {
          return selectViaNativePicker();
        }
        if (/NotAllowed|PermissionDenied/.test(name)) {
          return { ok: false, message: '权限被拒绝：请点地址栏左侧允许音频权限后重试（仅用于读取设备名）' };
        }
        if (/NotFound|DevicesNotFound/.test(name)) {
          return { ok: false, message: '未检测到麦克风，浏览器限制了设备列表枚举' };
        }
        return { ok: false, message: `获取设备列表失败：${(e && e.message) || name}` };
      }
    }
    return typeof md.selectAudioOutput === 'function'
      ? selectViaNativePicker()
      : { ok: false, message: '当前浏览器不支持枚举音频设备' };
  }

  async function selectDefault() {
    savePref({ isDefault: true, label: '', normLabel: '', ids: {}, updatedAt: Date.now() });
    await syncApplyPreference(false);
  }

  async function selectDevice(deviceId) {
    if (!deviceId || deviceId === '__system_default__') return selectDefault();
    let dev = cachedDevices.find((d) => d.deviceId === deviceId);
    if (!dev) {
      await refreshDevices();
      dev = cachedDevices.find((d) => d.deviceId === deviceId);
      if (!dev) return;
    }
    const prevIds = (currentPref && currentPref.normLabel === dev.normLabel && currentPref.ids) ? Object.assign({}, currentPref.ids) : {};
    prevIds[ORIGIN] = dev.deviceId;
    savePref({ isDefault: false, label: dev.label, normLabel: dev.normLabel, ids: prevIds, updatedAt: Date.now() });
    await syncApplyPreference(false);
  }

  const getState = () => {
    const matched = matchDevice(currentPref, cachedDevices);
    return {
      supported: hasSetSinkId(),
      permissionUnlocked,
      devices: cachedDevices.slice(),
      defaultDeviceLabel,
      pref: clonePref(currentPref),
      activeDeviceId: matched ? matched.deviceId : '',
      appliedSinkId,
      applyState,
      applyMessage,
    };
  };

  window.addEventListener(EV_SYNC, (e) => {
    currentPref = e && e.detail ? clonePref(e.detail.audioOutput) : null;
    syncApplyPreference(true);
  });

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => syncApplyPreference(true));
  }

  installMediaHooks();
  window.dispatchEvent(new CustomEvent(EV_REQ));
  syncApplyPreference(false);

  window.__biliAudioOutput = {
    getState,
    subscribe: (fn) => { if (typeof fn === 'function') listeners.add(fn); return () => listeners.delete(fn); },
    refreshDevices: async () => { await syncApplyPreference(true); return getState(); },
    requestPermission,
    selectViaNativePicker,
    selectDefault,
    selectDevice,
  };
})();
