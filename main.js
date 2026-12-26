/**
 * B站助手·直播最高画质 & 全站音频切换（MAIN world，同步支持抖音）
 *
 * - B站直播间（live.bilibili.com）：自动最高画质（快轮询 + 即时校验 + 防回弹）、
 *   隐藏中央清晰度 toast 改用带图小浮窗、连点点赞（30 连击）、福袋免遮挡延迟参与、音频切换。
 * - 抖音直播间（live.douyin.com/<房间号>）：通过播放器画质插件无感切到最高可用画质 +
 *   20s 防回弹监视（监听用户主动点击菜单即让位）+ 带图小浮窗 + 音频切换。
 * - 双站其他页面（*.bilibili.com / *.douyin.com）：仅挂载右侧悬浮球提供跨站统一记忆的音频输出切换。
 */
(() => {
  'use strict';

  const host = location.hostname;
  // 非 B 站直播子 iframe（如广告/统计/安全容器）直接退出，彻底消除多余内存与定时器开销
  if (window.top !== window && host !== 'live.bilibili.com') return;

  const isBiliLiveHost = () => host === 'live.bilibili.com';
  const isBiliRoom = () => isBiliLiveHost() && /^\/(?:blanc\/)?\d+/.test(location.pathname);
  const isBiliDynHost = () => host === 't.bilibili.com';
  const isDouyinHost = () => /(?:^|\.)douyin\.com$/i.test(host);
  const isDouyinLiveHost = () => host === 'live.douyin.com';
  const isDouyinRoom = () => isDouyinLiveHost() && /^\/\d+/.test(location.pathname);

  const SITE_NAME = isDouyinHost() ? '抖音' : 'B站';
  const ACCENT = isDouyinHost() ? '#fe2c55' : '#fb7299';
  const ACCENT_RGBA = isDouyinHost() ? '254,44,85' : '251,114,153';
  const TAG = `[${SITE_NAME}助手]`;
  const log = (...a) => console.log('%c' + TAG, `color:${ACCENT};font-weight:bold`, ...a);

  const EV_SETTING = 'bLiveMaxQuality:setting';
  const PLAYER_WAIT_TIMEOUT = 45_000;
  const VERIFY_TIMEOUT = 6_000;
  const MAX_ATTEMPTS = 4;
  const MONITOR_DURATION = 20_000;
  const MONITOR_POLL = 2_000;
  const MAX_REPINS = 2;

  let enabled = true;
  let mascotUrl = '';
  let sessionToken = 0;
  let lastUrl = location.href;
  let userPickedDouyinQuality = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, root = document) => root.querySelector(s);

  function h(tag, css, props, ...children) {
    const el = document.createElement(tag);
    if (css) el.style.cssText = css;
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'id' || k === 'title' || k === 'textContent' || k === 'type' || k === 'src' || k === 'alt') el[k] = v;
        else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
        else el.setAttribute(k, v);
      }
    }
    for (const c of children) if (c != null) el.append(c);
    return el;
  }

  function applyMascot(img) {
    if (!img) return;
    if (mascotUrl) {
      if (img.src !== mascotUrl) img.src = mascotUrl;
      img.style.visibility = 'visible';
    } else {
      img.style.visibility = 'hidden';
    }
  }

  /* ------------------- B站直播：播放器与画质控制 ------------------- */

  const getBiliPlayer = () => {
    const p = window.livePlayer;
    return p && typeof p.getPlayerInfo === 'function' &&
      (typeof p.switchQualityAsync === 'function' || typeof p.switchQuality === 'function')
      ? p : null;
  };

  async function getBiliInfo(p) {
    try {
      const raw = p.getPlayerInfo();
      return raw && typeof raw.then === 'function' ? await raw : raw;
    } catch { return null; }
  }

  function scoreBiliDesc(desc, qn) {
    const d = desc || '';
    let s = 0;
    if (/8\s*K/i.test(d)) s = 44000;
    else if (/4\s*K/i.test(d)) s = 22000;
    else if (/2\s*K/i.test(d)) s = 14400;
    else {
      const m = d.match(/(\d{3,4})\s*P/i);
      if (m) s = parseInt(m[1], 10) * 10;
      else if (/原画/.test(d)) s = 10805;
    }
    if (/高帧率|60/i.test(d)) s += 1.5;
    if (/原画/.test(d)) s += 0.5;
    if (/杜比|HDR|真彩/i.test(d)) s += 0.3;
    const n = Number(qn);
    if (!isNaN(n) && n > 0) s += Math.min(n, 99999) / 1e6;
    return s;
  }

  const rankBiliCandidates = (info) =>
    ((info && info.qualityCandidates) || [])
      .filter((c) => c && String(c.qn) !== '-1' && !/^\s*自动/.test(c.desc || ''))
      .map((c, i) => ({ c, i, score: scoreBiliDesc(c.desc, c.qn) }))
      .sort((a, b) => (b.score - a.score) || (a.i - b.i))
      .map((x) => x.c);

  const biliAutoActive = (info) => {
    const a = ((info && info.qualityCandidates) || []).find((c) => String(c.qn) === '-1');
    return !!(a && /自动（.+）/.test(a.desc || ''));
  };

  async function doBiliSwitch(p, qn) {
    if (typeof p.switchQualityAsync === 'function') {
      const res = await p.switchQualityAsync(String(qn));
      return { ok: !!(res && res.code === 0), res };
    }
    p.switchQuality(String(qn));
    return { ok: true, res: null };
  }

  async function waitBiliQuality(p, token, qn, timeout) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (token !== sessionToken || !enabled) return false;
      const cur = await getBiliInfo(p);
      if (cur && String(cur.quality) === String(qn)) return true;
      await sleep(200);
    }
    return false;
  }

  async function switchAndVerifyBili(p, token, qn) {
    try {
      const { ok, res } = await doBiliSwitch(p, qn);
      if (!ok) { log(`切换被拒绝：${res && res.msg}`, res); return false; }
    } catch (e) { log('切换调用出错', e); return false; }
    return waitBiliQuality(p, token, qn, VERIFY_TIMEOUT);
  }

  async function pinBiliToBest(p, token, best, candidates) {
    const target = String(best.qn);
    const info = await getBiliInfo(p);
    if (info && String(info.quality ?? '') !== target) {
      return switchAndVerifyBili(p, token, target);
    }
    // 已在最高档：先同档位切换尝试无感退出自动模式
    for (let i = 0; i < 2; i++) {
      try { await doBiliSwitch(p, target); } catch {}
      if (token !== sessionToken || !enabled) return false;
      const nowInfo = await getBiliInfo(p);
      if (nowInfo && String(nowInfo.quality ?? '') === target && !biliAutoActive(nowInfo)) return true;
      await sleep(i === 0 ? 500 : 900);
      const laterInfo = await getBiliInfo(p);
      if (laterInfo && String(laterInfo.quality ?? '') === target && !biliAutoActive(laterInfo)) return true;
    }
    const alt = candidates.find((c) => String(c.qn) !== target);
    if (!alt) return !biliAutoActive(await getBiliInfo(p));
    log(`同档位未能退出自动模式，改用 ${alt.desc} 中转…`);
    await switchAndVerifyBili(p, token, String(alt.qn));
    if (token !== sessionToken || !enabled) return false;
    return switchAndVerifyBili(p, token, target);
  }

  async function waitForBiliPlayer(token) {
    const started = Date.now();
    while (Date.now() - started < PLAYER_WAIT_TIMEOUT) {
      if (token !== sessionToken || !enabled) return null;
      const p = getBiliPlayer();
      if (p) {
        const info = await getBiliInfo(p);
        if (info && Array.isArray(info.qualityCandidates) && info.qualityCandidates.length) return p;
      }
      await sleep(Date.now() - started < 4000 ? 200 : 600);
    }
    return null;
  }

  async function applyBiliBestQuality(token) {
    const p = await waitForBiliPlayer(token);
    if (!p || token !== sessionToken || !enabled) return;

    const failed = new Set();
    let pinned = null;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      if (token !== sessionToken || !enabled) return;
      const info = await getBiliInfo(p);
      const candidates = rankBiliCandidates(info).filter((c) => !failed.has(String(c.qn)));
      if (!candidates.length) return;
      const best = candidates[0];
      if (await pinBiliToBest(p, token, best, candidates)) {
        log(`✔ 已固定为最高画质：${best.desc}`);
        pinned = best;
        break;
      }
      failed.add(String(best.qn));
    }
    if (!pinned) return;
    showNotice(pinned.desc);

    const started = Date.now();
    let repins = 0;
    while (Date.now() - started < MONITOR_DURATION) {
      if (token !== sessionToken || !enabled) return;
      await sleep(MONITOR_POLL);
      const info = await getBiliInfo(p);
      if (!info) continue;
      const auto = biliAutoActive(info);
      if (!auto && String(info.quality ?? '') !== String(pinned.qn)) return;
      if (!auto || repins >= MAX_REPINS) { if (auto) return; continue; }
      repins++;
      const cands = rankBiliCandidates(info);
      if (!cands[0]) return;
      if (await pinBiliToBest(p, token, cands[0], cands)) {
        log(`✔ 重新固定最高画质：${cands[0].desc}`);
        showNotice(cands[0].desc);
      }
    }
  }

  /* ------------------- 抖音直播：播放器画质插件控制 ------------------- */

  const DY_QUAL_ORDER = ['origin', 'uhd', 'hd', 'sd', 'ld'];
  const DY_QUAL_LABEL = { origin: '原画', uhd: '蓝光', hd: '超清', sd: '高清', ld: '标清' };
  const DY_CLEAN_KEY = 'blq-dy-clean-enabled';
  const DY_CLEAN_STYLE_ID = 'blq-dy-clean-style';
  const DY_EFFECT_LS_KEY = 'https://live.douyin.com-operation';

  let dyCleanEnabled = true;
  let dyCleanStatusEl = null;
  let dyChatCollapsedUrl = '';

  function collapseDyChatIfOpen(force = false) {
    if (!dyCleanEnabled || !isDouyinRoom()) return false;
    if (!force && dyChatCollapsedUrl === location.href) return true;
    const right = document.getElementById('RightBackgroundLayout');
    if (right && right.getBoundingClientRect().width <= 1) {
      dyChatCollapsedUrl = location.href;
      return true;
    }
    const aud = $('#chatroom [data-e2e="live-room-audience"]');
    const btn = aud && aud.parentElement && aud.parentElement.firstElementChild;
    if (!btn || !btn.querySelector('svg')) return false;
    try {
      btn.click();
      dyChatCollapsedUrl = location.href;
      return true;
    } catch { return false; }
  }

  function loadDyCleanEnabled() {
    try { return localStorage.getItem(DY_CLEAN_KEY) !== '0'; } catch { return true; }
  }

  function injectDyCleanStyle() {
    if (!document.documentElement || document.getElementById(DY_CLEAN_STYLE_ID)) return;
    document.documentElement.appendChild(h('style', null, {
      id: DY_CLEAN_STYLE_ID,
      textContent: [
        '#BottomLayout{display:none!important}',
        '#room_info_bar [data-e2e="hour-rank-entrance"],',
        '#room_info_bar [data-e2e="game-rank-entrance"],',
        '#room_info_bar [data-e2e="exhibition-banner"],',
        '#room_info_bar > div:last-child > div:has(iframe[src*="live_pc_indicator_container_douyin"]),',
        '#room_info_bar iframe[src*="live_pc_indicator_container_douyin"],',
        '#room_info_bar .__leftContainer > div:not([data-e2e="rooom-info-bar-anchor"]){display:none!important}',
      ].join(''),
    }));
  }

  function findDyEffectCtrl() {
    for (const sel of ['[data-e2e="gift-setting"]', '[data-e2e="effect-switch"]']) {
      const node = $(sel);
      if (!node) continue;
      try {
        const fk = Object.keys(node).find((k) => k.startsWith('__reactFiber'));
        let cur = fk ? node[fk] : null;
        for (let i = 0; i < 14 && cur; i++) {
          const mp = cur.memoizedProps;
          if (mp && typeof mp.onSwitch === 'function' && typeof mp.effectSwitchStatus === 'boolean') {
            return mp;
          }
          cur = cur.return;
        }
      } catch {}
    }
    return null;
  }

  let dyEffectSyncedUrl = '';

  function syncDyEffectSwitch(shouldBlock, force = false) {
    if (!force && shouldBlock && dyEffectSyncedUrl === location.href) return true;
    try { localStorage.setItem(DY_EFFECT_LS_KEY, shouldBlock ? 'true' : 'false'); } catch {}
    const ctrl = findDyEffectCtrl();
    if (ctrl) {
      // 抖音语义：effectSwitchStatus=false 表示已开启“屏蔽礼物特效”
      const wantStatus = !shouldBlock;
      if (ctrl.effectSwitchStatus !== wantStatus) {
        try { ctrl.onSwitch(wantStatus); } catch {}
      }
      if (shouldBlock) dyEffectSyncedUrl = location.href;
      else dyEffectSyncedUrl = '';
      return true;
    }
    const sw = $('[data-e2e="effect-switch"]');
    if (!sw) return false;
    const isBlocking = /254\s*,\s*44\s*,\s*85/.test(getComputedStyle(sw.firstElementChild || sw).backgroundColor || '');
    if (isBlocking !== shouldBlock) {
      try { (sw.firstElementChild || sw).click(); } catch {}
    }
    if (shouldBlock) dyEffectSyncedUrl = location.href;
    else dyEffectSyncedUrl = '';
    return true;
  }

  function applyDyClean(syncSwitch = true, collapseChat = false) {
    if (!isDouyinRoom()) {
      document.getElementById(DY_CLEAN_STYLE_ID)?.remove();
      return;
    }
    if (dyCleanEnabled) {
      injectDyCleanStyle();
      if (syncSwitch) syncDyEffectSwitch(true, true);
      if (collapseChat) collapseDyChatIfOpen(true);
    } else {
      document.getElementById(DY_CLEAN_STYLE_ID)?.remove();
      if (syncSwitch) syncDyEffectSwitch(false, true);
    }
  }

  function getDouyinPlayer() {
    const el = $('.douyin-player');
    return (el && el._player && el._player.proxy) || null;
  }

  function getDouyinQualityPlugin() {
    const proxy = getDouyinPlayer();
    const plugins = proxy && proxy._plugins;
    if (!Array.isArray(plugins)) return null;
    return plugins.find((pl) =>
      pl && typeof pl.getQualityInfo === 'function' &&
      typeof pl.getCurrentQuality === 'function' &&
      typeof pl.handleChangeQuality === 'function'
    ) || null;
  }

  const rankDouyinQualities = (info) => {
    const avail = new Set((info && Array.isArray(info.qualities) ? info.qualities : []));
    const ranked = DY_QUAL_ORDER.filter((q) => avail.has(q));
    for (const q of avail) if (!ranked.includes(q) && q !== 'ao' && q !== 'md') ranked.push(q);
    return ranked;
  };

  function getDouyinQualityState(pl) {
    try { return pl.getQualityInfo(); } catch { return null; }
  }

  function expectedDouyinReal(info, target) {
    return (info && info.realQualityMap && info.realQualityMap[target]) || target;
  }

  function isDouyinAtQuality(pl, info, target) {
    if (!info || info.isAbrOpen) return false;
    const exp = expectedDouyinReal(info, target);
    if (info.realCurrentQuality) return info.realCurrentQuality === exp || info.realCurrentQuality === target;
    // 部分协议/302地址无法从 src 反推 realCurrentQuality，此时比对目标流配置与当前播放源
    if (info.manulQuality !== target) return false;
    try {
      const proxy = getDouyinPlayer();
      const cfg = typeof pl.getUrlConfig === 'function' ? pl.getUrlConfig() : null;
      const curSrc = (proxy && (proxy.src || proxy.baseConfig?.url)) || '';
      if (cfg && cfg.finalUrl && curSrc) return curSrc.split('?')[0] === cfg.finalUrl.split('?')[0];
    } catch {}
    return true;
  }

  async function waitForDouyinPlugin(token) {
    const started = Date.now();
    let pluginSeenAt = 0;
    while (Date.now() - started < PLAYER_WAIT_TIMEOUT) {
      if (token !== sessionToken || !enabled) return null;
      const pl = getDouyinQualityPlugin();
      if (pl) {
        const info = getDouyinQualityState(pl);
        if (info && Array.isArray(info.qualities) && info.qualities.length) {
          if (!pluginSeenAt) pluginSeenAt = Date.now();
          const proxy = getDouyinPlayer();
          const v = $('.douyin-player video');
          // 必须等到播放器吐出首帧（_hasFirstFramed / readyState>=2），否则早期 updateConfig 会被核心吞掉，
          // 造成“按钮显示原画、实际仍播默认画质”的假切换（兜底最多多等 4s）
          const streamReady = !!(proxy && (proxy._core?._hasFirstFramed || (v && v.readyState >= 2 && v.videoWidth > 0)));
          if (streamReady || Date.now() - pluginSeenAt >= 4000) return pl;
        }
      }
      await sleep(Date.now() - started < 4000 ? 150 : 400);
    }
    return null;
  }

  function switchDouyinQuality(pl, target) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (res) => { if (!done) { done = true; resolve(res); } };
      const timer = setTimeout(() => finish({ ok: true, timeout: true }), 2500);
      try {
        // 若 state.manulQuality 已是 target 但实际流不是 target，handleChangeQuality 会直接 return sameQuality，
        // 此时通过 setState(..., true) 强制触发 updateUrl() 刷新真实播放流
        const info = getDouyinQualityState(pl);
        const alreadyManual = pl.state && pl.state.manulQuality === target;
        if (alreadyManual && !isDouyinAtQuality(pl, info, target) && typeof pl.setState === 'function') {
          clearTimeout(timer);
          pl.setState({ manulQuality: target, isAbrOpen: false }, true);
          finish({ ok: true, forced: true });
          return;
        }
        pl.handleChangeQuality(target, (res) => {
          clearTimeout(timer);
          const ok = !(res && res.success === false);
          finish({ ok, sameQuality: !!(res && res.sameQuality) });
        });
      } catch {
        clearTimeout(timer);
        finish({ ok: false });
      }
    });
  }

  async function verifyDouyinQuality(pl, token, target) {
    const started = Date.now();
    let nudged = false;
    while (Date.now() - started < VERIFY_TIMEOUT) {
      if (token !== sessionToken || !enabled) return false;
      const info = getDouyinQualityState(pl);
      if (isDouyinAtQuality(pl, info, target)) return true;
      // 若 1.2s 后仍停在旧流，强制补打一次 updateUrl 避免空等
      if (!nudged && Date.now() - started >= 1200 && typeof pl.setState === 'function') {
        nudged = true;
        try { pl.setState({ manulQuality: target, isAbrOpen: false }, true); } catch {}
      }
      await sleep(180);
    }
    return false;
  }

  async function applyDouyinBestQuality(token) {
    if (!isDouyinRoom()) return;
    userPickedDouyinQuality = false;
    // 抢在播放器初始化前预置本地画质偏好为原画，让首屏直接拉原画流
    try { if (localStorage.getItem('webcast_local_quality') !== 'origin') localStorage.setItem('webcast_local_quality', 'origin'); } catch {}

    const pl = await waitForDouyinPlugin(token);
    if (!pl || token !== sessionToken || !enabled) return;

    const failed = new Set();
    let pinned = '';
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      if (token !== sessionToken || !enabled) return;
      const info = getDouyinQualityState(pl);
      const list = rankDouyinQualities(info).filter((q) => !failed.has(q));
      if (!list.length) return;
      const best = list[0];

      if (isDouyinAtQuality(pl, info, best)) {
        // 即使真实流已是最高档，若 state.manulQuality 尚未显式固定也顺手锁定防 ABR 回落
        if (pl.state && pl.state.manulQuality !== best) {
          try { pl.handleChangeQuality(best); } catch {}
        }
        try { localStorage.setItem('webcast_local_quality', best); } catch {}
        pinned = best;
        log(`✔ 当前已是最高画质：${DY_QUAL_LABEL[best] || best}（real=${info.realCurrentQuality || 'matched'}）`);
        break;
      }

      const sw = await switchDouyinQuality(pl, best);
      // 若 handleChangeQuality 返回 sameQuality 但流仍未对齐，强制 updateUrl 一次
      if (sw.ok && sw.sameQuality && typeof pl.setState === 'function') {
        const cur = getDouyinQualityState(pl);
        if (!isDouyinAtQuality(pl, cur, best)) {
          try { pl.setState({ manulQuality: best, isAbrOpen: false }, true); } catch {}
        }
      }

      if (sw.ok && await verifyDouyinQuality(pl, token, best)) {
        try { localStorage.setItem('webcast_local_quality', best); } catch {}
        pinned = best;
        const after = getDouyinQualityState(pl);
        log(`✔ 已固定为最高画质：${DY_QUAL_LABEL[best] || best}（real=${(after && after.realCurrentQuality) || 'matched'}）`);
        break;
      }

      // 关键防误降级：仅当播放器明确拒绝或限制了该档位时才降级尝试下一档；
      // 若此时 manulQuality 已是 best 且未被限制，说明只是慢加载或流格式特殊，切勿主动把原画降成蓝光
      const latest = getDouyinQualityState(pl);
      const limited = pl._config && pl._config.qualityLimit && pl._config.qualityLimit !== best;
      if (sw.ok && !limited && latest && latest.manulQuality === best && !latest.isAbrOpen) {
        log(`画质保持在 ${DY_QUAL_LABEL[best] || best}（real=${latest.realCurrentQuality || 'unknown'}），不主动降级`);
        pinned = best;
        break;
      }
      failed.add(best);
    }
    if (!pinned) return;
    showNotice(DY_QUAL_LABEL[pinned] || pinned);

    // 20 秒防回弹监视：未主动点击清晰度面板却被系统降档时自动拉回
    const started = Date.now();
    let repins = 0;
    while (Date.now() - started < MONITOR_DURATION) {
      if (token !== sessionToken || !enabled || userPickedDouyinQuality) return;
      await sleep(MONITOR_POLL);
      const curPl = getDouyinQualityPlugin();
      if (!curPl) continue;
      const info = getDouyinQualityState(curPl);
      if (!info || isDouyinAtQuality(curPl, info, pinned)) continue;
      if (repins >= MAX_REPINS) return;
      repins++;
      log(`检测到画质回落(${info.realCurrentQuality || info.manulQuality})，拉回 ${DY_QUAL_LABEL[pinned] || pinned}…`);
      const sw = await switchDouyinQuality(curPl, pinned);
      if (sw.ok && await verifyDouyinQuality(curPl, token, pinned)) {
        showNotice(DY_QUAL_LABEL[pinned] || pinned);
      }
    }
  }

  /* ------------------- B站中央 toast 隐藏 ------------------- */

  const TOAST_HIDE = 'data-blq-hide';
  const QUALITY_RE = /清晰度|画质/;

  function injectToastStyle() {
    if (!document.documentElement || document.getElementById('blq-style')) return;
    document.documentElement.appendChild(h('style', null, {
      id: 'blq-style',
      textContent: `.web-player-toast[${TOAST_HIDE}]{display:none!important}`,
    }));
  }

  function applyToastState(t) {
    if (QUALITY_RE.test(t.textContent || '')) t.setAttribute(TOAST_HIDE, '1');
    else t.removeAttribute(TOAST_HIDE);
  }

  function markToasts(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.classList && root.classList.contains('web-player-toast')) applyToastState(root);
    if (root.querySelectorAll) for (const t of root.querySelectorAll('.web-player-toast')) applyToastState(t);
  }

  function installToastGuard() {
    injectToastStyle();
    const target = document.documentElement;
    if (!target) { setTimeout(installToastGuard, 50); return; }
    markToasts(target);
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'childList') for (const n of m.addedNodes) markToasts(n);
        else if (m.type === 'characterData') markToasts(m.target.parentElement);
      }
    }).observe(target, { childList: true, subtree: true, characterData: true });
  }

  /* ------------------- 画质提示小浮窗（双站共用） ------------------- */

  function findPlayerRect(doc) {
    const sels = isDouyinHost()
      ? ['.douyin-player', 'video']
      : ['#player-ctnr', 'iframe[src*="blanc"]', '[class*="player-section"]', '[class*="live-player-ctnr"]', 'video'];
    for (const sel of sels) {
      let best = null;
      for (const el of doc.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width >= 300 && r.height >= 160 && (!best || r.width * r.height > best.width * best.height)) best = r;
      }
      if (best) return best;
    }
    return null;
  }

  function showNotice(desc) {
    try {
      let doc = document, win = window;
      try { if (window.top !== window && window.top.document.body) { doc = window.top.document; win = window.top; } } catch {}
      if (!doc.body) return;
      const old = doc.getElementById('blq-notice');
      if (old) old.remove();

      const rect = findPlayerRect(doc);
      const below = rect && rect.bottom + 78 < win.innerHeight;
      const pos = below
        ? `position:absolute;left:${Math.round(rect.left + win.scrollX)}px;top:${Math.round(rect.bottom + win.scrollY + 8)}px`
        : 'position:fixed;left:16px;bottom:96px';

      const img = h('img', 'width:42px;height:42px;border-radius:9px;object-fit:cover;flex:0 0 auto;border:1px solid rgba(255,255,255,.35)', { alt: '' });
      applyMascot(img);
      const box = h('div',
        `${pos};z-index:2147483000;display:flex;align-items:center;gap:8px;padding:6px 14px 6px 6px;border-radius:12px;background:rgba(18,18,18,.86);color:#fff;font:13px/1.45 "Microsoft YaHei",system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.4);border:1px solid rgba(${ACCENT_RGBA},.55);max-width:320px;pointer-events:none;opacity:0;transition:opacity .25s,transform .25s;transform:translateY(-4px)`,
        { id: 'blq-notice' },
        img,
        h('div', 'display:flex;flex-direction:column;gap:1px;min-width:0', null,
          h('span', `color:${ACCENT};font-weight:700`, { textContent: '已固定最高画质' }),
          h('span', 'opacity:.92', { textContent: desc || '' }))
      );
      doc.body.appendChild(box);
      requestAnimationFrame(() => { box.style.opacity = '1'; box.style.transform = 'translateY(0)'; });
      setTimeout(() => {
        box.style.opacity = '0';
        box.style.transform = 'translateY(-4px)';
        setTimeout(() => box.remove(), 350);
      }, 4200);
    } catch {}
  }

  /* ------------------- B站直播专属：点赞与天选福袋 ------------------- */

  const LIKE_TARGET = 30;
  const LIKE_SELS = ['.like-btn', '[class*="like-btn"]', '[class*="likeBtn"]', '.icon-right-part [class*="like"]'];
  const BAG_STYLE_ID = 'blq-bag-style';
  const BAG_INNER_ID = 'blq-bag-inner-style';
  const BAG_HIDE_ATTR = 'data-blq-bag-hidden';
  const BAG_KEY = 'blq-bag-enabled';

  let likeRunning = false;
  let menuStatusEl = null;
  let bagEnabled = true;
  let bagTimer = null;
  let bagAt = 0;
  let bagStatusEl = null;
  let bagCropKey = '';

  const deepQuery = (sel, root = document) => {
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { const inner = deepQuery(sel, el.shadowRoot); if (inner) return inner; }
    }
    return null;
  };

  function collectDocs() {
    const docs = [];
    const walk = (doc, d) => {
      if (!doc || d > 3 || docs.includes(doc)) return;
      docs.push(doc);
      for (const f of doc.querySelectorAll('iframe')) {
        try { if (f.contentDocument) walk(f.contentDocument, d + 1); } catch {}
      }
    };
    walk(document, 0);
    return docs;
  }

  const findLikeBtn = () => {
    for (const doc of collectDocs()) {
      for (const sel of LIKE_SELS) {
        const el = deepQuery(sel, doc);
        if (el) return { el, doc };
      }
    }
    return null;
  };

  const readCombo = (doc) => {
    const m = (doc || document).querySelector('[class*="like-multiplier"]');
    const n = m ? parseInt((m.textContent || '').replace(/[^\d]/g, ''), 10) : NaN;
    return isNaN(n) ? null : n;
  };

  function setStatusColor(el, text, kind) {
    if (!el) return;
    el.textContent = text || '';
    el.style.color = kind === 'err' ? '#ff7b7b' : kind === 'warn' ? '#ffd479' : kind === 'ok' ? '#7ee787' : 'rgba(255,255,255,.72)';
  }

  const setMenuStatus = (t, k) => setStatusColor(menuStatusEl, t, k);
  const setBagStatus = (t, k) => setStatusColor(bagStatusEl, t, k);

  async function runLikeSequence(setStatus) {
    if (likeRunning) return;
    likeRunning = true;
    try {
      let found = findLikeBtn();
      const waitStart = Date.now();
      while (!found && Date.now() - waitStart < 20_000) {
        setStatus('正在等待点赞按钮…', 'run');
        await sleep(300);
        found = findLikeBtn();
      }
      if (!found) { setStatus('未找到点赞按钮', 'warn'); return; }

      const start = Date.now();
      let clicks = 0, maxCombo = 0, lastGain = start;
      while (clicks < 220 && Date.now() - start < 35_000) {
        if (!found.doc.contains(found.el)) {
          found = findLikeBtn();
          if (!found) { setStatus(`点赞中断（已点 ${clicks} 次，x${maxCombo}）`, 'warn'); return; }
        }
        if (found.el.classList.contains('disabled') || found.el.hasAttribute('disabled')) {
          setStatus(`按钮不可用（已点 ${clicks} 次，x${maxCombo}）`, 'warn');
          return;
        }
        found.el.click();
        clicks++;
        const combo = readCombo(found.doc);
        if (combo !== null && combo > maxCombo) { maxCombo = combo; lastGain = Date.now(); }
        if (clicks % 5 === 0) setStatus(`点赞中… ${clicks} 次（连击 x${maxCombo}）`, 'run');
        if (maxCombo >= LIKE_TARGET) { setStatus(`✓ 连击 x${maxCombo} 达成（点击 ${clicks} 次）`, 'ok'); return; }
        if (Date.now() - lastGain > 8000) { setStatus(`连击停在 x${maxCombo}（点击 ${clicks} 次）`, 'warn'); return; }
        await sleep(150);
      }
      setStatus(`已点击 ${clicks} 次，连击 x${maxCombo}`, maxCombo >= LIKE_TARGET ? 'ok' : 'warn');
    } finally { likeRunning = false; }
  }

  const findBagFrame = () => {
    for (const doc of collectDocs()) {
      const f = doc.querySelector('iframe[src*="live-lottery"]');
      if (f) { try { if (f.contentDocument) return { frame: f, doc: f.contentDocument }; } catch {} }
    }
    return null;
  };

  const bagBox = (f) => f.closest('.m-nobar__popup-container') || f.parentElement;

  const findBagBtn = (doc) => {
    for (const el of doc.querySelectorAll('.action-btn,[class*="btn"]')) {
      const t = (el.textContent || '').trim();
      if (t && t.length <= 12 && /参与/.test(t)) return el;
    }
    return null;
  };

  const bagText = (doc) => ((doc.querySelector('#app') || doc.body)?.textContent || '').replace(/\s+/g, ' ').trim();

  function restoreBagMasks() {
    for (const el of document.querySelectorAll(`[${BAG_HIDE_ATTR}]`)) {
      el.removeAttribute(BAG_HIDE_ATTR);
      el.style.removeProperty('display');
    }
  }

  function scanBag() {
    if (!isBiliLiveHost()) return;
    const found = findBagFrame();
    if (!found) { restoreBagMasks(); return; }
    if (!bagEnabled) return;

    if (!document.getElementById(BAG_STYLE_ID)) {
      (document.documentElement || document.body).appendChild(h('style', null, {
        id: BAG_STYLE_ID,
        textContent: `.m-nobar__popup-container:has(iframe[src*="live-lottery"]){position:fixed!important;top:auto!important;left:auto!important;right:10px!important;bottom:96px!important;transform:scale(.5)!important;transform-origin:bottom right!important;z-index:2147481000!important;background:transparent!important;box-shadow:none!important;border:0!important}.m-nobar__popup-container:has(iframe[src*="live-lottery"]) *:not(iframe),.m-nobar__popup-container__scrollbar{background-color:transparent!important;border-color:transparent!important;box-shadow:none!important}`,
      }));
    }
    const { frame, doc } = found;
    if (!doc.getElementById(BAG_INNER_ID)) {
      (doc.head || doc.documentElement).appendChild(h('style', null, {
        id: BAG_INNER_ID,
        textContent: `html,body,#app,.lottery-user-container,.web-container,#app>div{background:transparent!important;background-image:none!important;box-shadow:none!important}[class*="mask" i],[class*="dim" i],[class*="overlay" i],[class*="backdrop" i],[class*="shade" i]{background:transparent!important;background-image:none!important;pointer-events:none!important}img.close-btn,.close-btn{width:60px!important;height:60px!important;opacity:1!important;cursor:pointer!important;z-index:10!important}`,
      }));
    }
    const box = bagBox(frame);
    if (box) {
      const card = doc.querySelector('.panel-container,.lucky-bag-content,#app>div');
      if (!card) {
        if (bagCropKey !== 'empty') { bagCropKey = 'empty'; box.style.setProperty('clip-path', 'inset(0 0 100% 0)', 'important'); }
      } else {
        const W = box.offsetWidth, H = box.offsetHeight, cr = card.getBoundingClientRect(), s = 0.5, pad = 6;
        const inset = [
          Math.max(0, Math.round(H - (H - cr.top) * s - pad)),
          Math.max(0, Math.round((W - cr.right) * s - pad)),
          Math.max(0, Math.round((H - cr.bottom) * s - pad)),
          Math.max(0, Math.round(W - (W - cr.left) * s - pad)),
        ];
        const key = inset.join('|');
        if (key !== bagCropKey) { bagCropKey = key; box.style.setProperty('clip-path', `inset(${inset.map((n) => n + 'px').join(' ')})`, 'important'); }
      }
    }
    for (const el of document.querySelectorAll('div,section,aside')) {
      if (el.id === 'blq-widget' || el.closest('#blq-widget') || el.querySelector('iframe[src*="live-lottery"]') || el.hasAttribute(BAG_HIDE_ATTR)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.pointerEvents === 'none' || (cs.position !== 'fixed' && cs.position !== 'absolute') || (parseInt(cs.zIndex, 10) || 0) < 100) continue;
      const r = el.getBoundingClientRect();
      if (r.width < innerWidth * 0.8 || r.height < innerHeight * 0.7 || !/mask|shade|overlay|dim|backdrop/i.test(`${el.className} ${el.id}`)) continue;
      el.setAttribute(BAG_HIDE_ATTR, '1');
      el.style.setProperty('display', 'none', 'important');
    }

    const btn = findBagBtn(doc);
    if (!btn) return;
    if (/已参与|已开奖|已结束/.test(btn.textContent || '')) { setBagStatus('✓ 已参与本次福袋'); return; }
    if (bagTimer || Date.now() < bagAt + 90_000) return;
    if (/电池|支付|开通|金瓜子|余额/.test(bagText(doc))) { setBagStatus('⚠ 需花费，未自动参与', 'warn'); return; }
    if (btn.classList.contains('disabled') || btn.hasAttribute('disabled')) { setBagStatus('⚠ 按钮不可用', 'warn'); return; }

    const delay = 10_000 + Math.round(Math.random() * 3000);
    setBagStatus(`福袋已挪角落，${Math.round(delay / 1000)} 秒后参与…`);
    bagTimer = setTimeout(async () => {
      bagTimer = null;
      const f2 = findBagFrame(), b2 = f2 && findBagBtn(f2.doc);
      if (!b2) { setBagStatus('福袋已结束'); return; }
      try {
        b2.click();
        bagAt = Date.now();
        setBagStatus('已点击参与，确认中…');
        await sleep(1800);
        const f3 = findBagFrame();
        if (!f3) { setBagStatus('✓ 已自动参与（面板已关闭）', 'ok'); return; }
        const b3 = findBagBtn(f3.doc);
        if (b3 && /已参与/.test(b3.textContent || '')) setBagStatus('✓ 已自动参与福袋', 'ok');
        else if (/电池|支付|开通|金瓜子/.test(bagText(f3.doc))) setBagStatus('⚠ 可能需要花费，请手动确认', 'warn');
        else setBagStatus('✓ 已点击参与', 'ok');
      } catch (e) { setBagStatus('参与失败：' + String(e).slice(0, 32), 'warn'); }
    }, delay);
  }

  /* ------------------- 右侧悬浮球（双站统一） ------------------- */

  const FAB_KEY = 'blq-fab-top-pct';
  let widgetRefs = null;
  let audioUnsub = null;

  const loadFabTop = () => {
    try { const n = parseFloat(localStorage.getItem(FAB_KEY)); if (!isNaN(n) && n >= 8 && n <= 92) return n; } catch {}
    return 50;
  };

  function syncWidgetMode() {
    if (!widgetRefs) return;
    const biliLive = isBiliRoom();
    const dyLive = isDouyinRoom();
    widgetRefs.headText.textContent = biliLive ? '直播助手' : `${SITE_NAME}助手`;
    widgetRefs.liveSection.style.display = biliLive ? 'flex' : 'none';
    widgetRefs.douyinSection.style.display = dyLive ? 'flex' : 'none';
    widgetRefs.divider.style.display = (biliLive || dyLive) ? 'block' : 'none';
    applyMascot(widgetRefs.headImg);
    applyMascot(widgetRefs.fabImg);
    if (biliLive) widgetRefs.refreshBagState();
    if (dyLive) widgetRefs.refreshDyCleanState();
  }

  function ensureWidget() {
    if (window.top !== window || !document.body) return;
    if (document.getElementById('blq-widget')) { syncWidgetMode(); return; }

    if (document.documentElement && !document.getElementById('blq-wstyle')) {
      document.documentElement.appendChild(h('style', null, {
        id: 'blq-wstyle',
        textContent: `#blq-audio-list::-webkit-scrollbar{width:5px}#blq-audio-list::-webkit-scrollbar-thumb{background:rgba(255,255,255,.22);border-radius:3px}#blq-audio-list::-webkit-scrollbar-thumb:hover{background:rgba(${ACCENT_RGBA},.55)}`,
      }));
    }

    let fabTop = loadFabTop();
    const headImg = h('img', 'width:26px;height:26px;border-radius:7px;object-fit:cover;flex:0 0 auto', { alt: '' });
    const headText = h('span', `font-weight:700;color:${ACCENT};flex:1 1 auto`);
    const head = h('div', 'display:flex;align-items:center;gap:8px;padding:2px 2px 8px;border-bottom:1px solid rgba(255,255,255,.12);margin-bottom:6px', null, headImg, headText);

    // B站直播间专属功能区块
    const bagStateEl = h('span', 'flex:0 0 auto;font-size:12px');
    const refreshBagState = () => {
      bagStateEl.textContent = bagEnabled ? '已开启' : '已关闭';
      bagStateEl.style.color = bagEnabled ? '#7ee787' : 'rgba(255,255,255,.45)';
    };
    const makeItem = (icon, label, onClick, rightEl) => h('div',
      'display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:8px;cursor:pointer;user-select:none',
      { on: {
        click: onClick,
        mouseenter: (e) => { e.currentTarget.style.background = `rgba(${ACCENT_RGBA},.18)`; },
        mouseleave: (e) => { e.currentTarget.style.background = 'transparent'; },
      } },
      h('span', 'flex:0 0 auto', { textContent: icon }),
      h('span', 'flex:1 1 auto;min-width:0', { textContent: label }),
      rightEl
    );

    menuStatusEl = h('div', 'margin-top:4px;padding:0 4px;font-size:12px;color:rgba(255,255,255,.75)', { id: 'blq-menu-status' });
    bagStatusEl = h('div', 'margin-top:2px;padding:0 4px;font-size:12px;color:rgba(255,255,255,.7)', { id: 'blq-bag-status' });

    const liveSection = h('div', 'display:flex;flex-direction:column', null,
      h('div', 'display:flex;flex-direction:column;gap:4px', null,
        makeItem('👍', `连点点赞（冲到 ${LIKE_TARGET} 连击）`, () => runLikeSequence(setMenuStatus)),
        makeItem('🎁', '福袋免遮挡 + 延迟自动参与', () => {
          bagEnabled = !bagEnabled;
          try { localStorage.setItem(BAG_KEY, bagEnabled ? '1' : '0'); } catch {}
          if (!bagEnabled) {
            if (bagTimer) { clearTimeout(bagTimer); bagTimer = null; }
            document.getElementById(BAG_STYLE_ID)?.remove();
            const f = findBagFrame();
            if (f) { bagBox(f.frame)?.style.removeProperty('clip-path'); f.doc.getElementById(BAG_INNER_ID)?.remove(); }
            bagCropKey = '';
            restoreBagMasks();
            setBagStatus('已关闭：恢复默认样式');
          } else {
            setBagStatus('已开启：缩到角落并延迟参与');
            scanBag();
          }
          refreshBagState();
        }, bagStateEl)
      ),
      menuStatusEl, bagStatusEl
    );

    const divider = h('div', 'height:1px;background:rgba(255,255,255,.12);margin:8px 0');

    // 抖音直播间专属：一键界面净化开关
    const dyCleanStateEl = h('span', 'flex:0 0 auto;font-size:12px');
    const refreshDyCleanState = () => {
      dyCleanStateEl.textContent = dyCleanEnabled ? '已开启' : '已关闭';
      dyCleanStateEl.style.color = dyCleanEnabled ? '#7ee787' : 'rgba(255,255,255,.45)';
    };
    dyCleanStatusEl = h('div', 'margin-top:2px;padding:0 4px;font-size:11.5px;color:rgba(255,255,255,.68)', { id: 'blq-dy-clean-status' });
    const dyCleanItem = makeItem('✨', '界面净化（去礼物/榜单/特效）', () => {
      dyCleanEnabled = !dyCleanEnabled;
      try { localStorage.setItem(DY_CLEAN_KEY, dyCleanEnabled ? '1' : '0'); } catch {}
      applyDyClean(true, dyCleanEnabled);
      refreshDyCleanState();
      setStatusColor(dyCleanStatusEl, dyCleanEnabled ? '✓ 已净化界面、屏蔽特效并收起聊天栏' : '已恢复抖音原始界面', dyCleanEnabled ? 'ok' : 'normal');
    }, dyCleanStateEl);
    dyCleanItem.id = 'blq-dy-clean-toggle';
    const douyinSection = h('div', 'display:none;flex-direction:column', null, dyCleanItem, dyCleanStatusEl);

    // 双站通用音频输出切换
    const audioApi = window.__biliAudioOutput;
    const audioListEl = h('div', 'display:flex;flex-direction:column;gap:3px;max-height:210px;overflow-y:auto;padding-right:2px', { id: 'blq-audio-list' });
    const audioStatusEl = h('div', 'padding:0 4px;font-size:11.5px;line-height:1.45;color:rgba(255,255,255,.72);word-break:break-word', { id: 'blq-audio-status' });
    const refreshBtn = h('button',
      'border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.06);color:rgba(255,255,255,.8);border-radius:6px;padding:1px 7px;font-size:11px;cursor:pointer;line-height:1.5',
      { type: 'button', textContent: '↻ 刷新', on: {
        click: async () => { if (audioApi) { setStatusColor(audioStatusEl, '正在刷新…'); await audioApi.refreshDevices(); } },
        mouseenter: (e) => { e.currentTarget.style.borderColor = `rgba(${ACCENT_RGBA},.7)`; },
        mouseleave: (e) => { e.currentTarget.style.borderColor = 'rgba(255,255,255,.2)'; },
      } });

    const audioSection = h('div', 'display:flex;flex-direction:column;gap:6px', null,
      h('div', 'display:flex;align-items:center;gap:6px;padding:0 4px;font-size:12px;color:rgba(255,255,255,.88)', null,
        h('span', 'font-weight:600;flex:1 1 auto', { textContent: '🔊 音频输出设备' }),
        refreshBtn),
      audioListEl, audioStatusEl
    );

    const menu = h('div',
      `display:none;flex-direction:column;width:248px;padding:10px;border-radius:12px;background:rgba(18,18,18,.94);color:#fff;border:1px solid rgba(${ACCENT_RGBA},.5);box-shadow:0 8px 26px rgba(0,0,0,.5);max-height:calc(100vh - 96px);overflow-y:auto;box-sizing:border-box`,
      { id: 'blq-menu', on: { click: (e) => e.stopPropagation() } },
      head, liveSection, douyinSection, divider, audioSection
    );

    const fabImg = h('img', 'width:100%;height:100%;object-fit:cover;display:block;pointer-events:none', { alt: '' });
    const fab = h('div',
      `width:46px;height:46px;border-radius:50%;overflow:hidden;cursor:pointer;background:#111;flex:0 0 auto;touch-action:none;border:2px solid rgba(${ACCENT_RGBA},.75);box-shadow:0 4px 14px rgba(0,0,0,.45);transition:transform .15s ease`,
      { id: 'blq-fab', on: {
        mouseenter: () => { fab.style.transform = 'scale(1.06)'; },
        mouseleave: () => { fab.style.transform = 'scale(1)'; },
      } },
      fabImg
    );

    const root = h('div',
      `position:fixed;right:10px;top:${fabTop}%;transform:translateY(-50%);z-index:2147482000;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font:13px/1.5 "Microsoft YaHei",system-ui,sans-serif`,
      { id: 'blq-widget' },
      menu, fab
    );

    const makeDevRow = (label, sub, selected, onClick) => {
      const bg = selected ? `rgba(${ACCENT_RGBA},.24)` : 'rgba(255,255,255,.04)';
      return h('div',
        `display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;cursor:pointer;user-select:none;background:${bg};border:1px solid ${selected ? `rgba(${ACCENT_RGBA},.65)` : 'transparent'}`,
        { title: sub ? `${label}（${sub}）` : label, on: {
          click: onClick,
          mouseenter: (e) => { if (!selected) e.currentTarget.style.background = `rgba(${ACCENT_RGBA},.14)`; },
          mouseleave: (e) => { e.currentTarget.style.background = bg; },
        } },
        h('div', 'display:flex;flex-direction:column;flex:1 1 auto;min-width:0', null,
          h('span', `font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${selected ? '#fff' : 'rgba(255,255,255,.88)'}`, { textContent: label }),
          sub ? h('span', 'font-size:11px;color:rgba(255,255,255,.48);white-space:nowrap;overflow:hidden;text-overflow:ellipsis', { textContent: sub }) : null),
        h('span', `flex:0 0 auto;font-size:12px;font-weight:700;color:${ACCENT}`, { textContent: selected ? '✓' : '' })
      );
    };

    const renderAudioUI = (state) => {
      audioListEl.textContent = '';
      if (!audioApi || !state) { setStatusColor(audioStatusEl, '音频模块未就绪', 'warn'); return; }
      const activeName = state.pref && !state.pref.isDefault && state.pref.label ? state.pref.label : '跟随系统默认';
      fab.title = `${isBiliRoom() ? '直播助手' : `${SITE_NAME}助手`}（音频：${activeName}）`;
      if (!state.supported) { setStatusColor(audioStatusEl, state.applyMessage || '不支持切换音频输出', 'err'); return; }

      const isDef = !state.pref || !!state.pref.isDefault;
      audioListEl.appendChild(makeDevRow('跟随系统默认', state.defaultDeviceLabel ? `当前默认：${state.defaultDeviceLabel}` : '', isDef, () => audioApi.selectDefault()));

      if (!state.permissionUnlocked) {
        if (state.pref && !state.pref.isDefault && state.pref.label) {
          audioListEl.appendChild(h('div',
            'padding:5px 8px;border-radius:7px;font-size:11.5px;background:rgba(255,212,121,.12);color:#ffd479;border:1px solid rgba(255,212,121,.28);margin-top:2px',
            { textContent: `已记忆：${state.pref.label}` }));
        }
        const authBtn = h('button',
          `margin-top:4px;padding:7px 10px;border-radius:8px;border:none;background:${ACCENT};color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;width:100%`,
          { type: 'button', textContent: '🔓 获取系统输出设备列表', on: { click: async () => {
            authBtn.disabled = true;
            authBtn.textContent = '正在请求授权…';
            const r = await audioApi.requestPermission();
            if (r && !r.ok) {
              setStatusColor(audioStatusEl, r.message, 'warn');
              authBtn.disabled = false;
              authBtn.textContent = '🔓 获取系统输出设备列表';
            }
          } } });
        audioListEl.appendChild(authBtn);
        audioListEl.appendChild(h('div', 'font-size:11px;color:rgba(255,255,255,.45);padding:2px 4px;line-height:1.4',
          { textContent: '首次在当前域名需允许音频权限以读取设备名，获取后瞬间释放，绝不录音。' }));
      } else if (!state.devices.length) {
        audioListEl.appendChild(h('div', 'font-size:12px;color:rgba(255,255,255,.5);padding:6px 4px', { textContent: '未检测到其他输出设备' }));
      } else {
        for (const d of state.devices) {
          audioListEl.appendChild(makeDevRow(d.label, '', !isDef && state.activeDeviceId === d.deviceId, () => audioApi.selectDevice(d.deviceId)));
        }
      }
      const kind = state.applyState === 'applied' ? 'ok' : state.applyState === 'error' ? 'err' : /offline|need_permission/.test(state.applyState) ? 'warn' : 'normal';
      setStatusColor(audioStatusEl, state.applyMessage, kind);
    };

    if (audioApi) {
      if (audioUnsub) try { audioUnsub(); } catch {}
      audioUnsub = audioApi.subscribe(renderAudioUI);
      renderAudioUI(audioApi.getState());
    }

    const layoutMenu = () => { root.style.flexDirection = fabTop > 55 ? 'column' : 'column-reverse'; };
    layoutMenu();

    // 保留上下拖拽悬浮球能力（仅去掉文字提示）
    let down = false, dragged = false, startY = 0, startTop = fabTop, suppressUntil = 0;
    fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      down = true; dragged = false; startY = e.clientY; startTop = fabTop;
      try { fab.setPointerCapture(e.pointerId); } catch {}
    });
    fab.addEventListener('pointermove', (e) => {
      if (!down) return;
      const dy = e.clientY - startY;
      if (!dragged && Math.abs(dy) < 5) return;
      dragged = true;
      fabTop = Math.min(92, Math.max(8, startTop + (dy / Math.max(innerHeight, 1)) * 100));
      root.style.top = `${fabTop}%`;
    });
    const endDrag = (e) => {
      if (!down) return;
      down = false;
      try { fab.releasePointerCapture(e.pointerId); } catch {}
      if (dragged) {
        try { localStorage.setItem(FAB_KEY, String(Math.round(fabTop * 10) / 10)); } catch {}
        layoutMenu();
        suppressUntil = Date.now() + 250;
      }
    };
    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', endDrag);
    fab.addEventListener('click', (e) => {
      e.stopPropagation();
      if (Date.now() < suppressUntil) return;
      const open = menu.style.display === 'flex';
      menu.style.display = open ? 'none' : 'flex';
      if (!open) { layoutMenu(); if (audioApi) audioApi.refreshDevices(); }
    });
    document.addEventListener('click', () => { menu.style.display = 'none'; });

    document.body.appendChild(root);
    widgetRefs = { headImg, fabImg, headText, liveSection, douyinSection, divider, refreshBagState, refreshDyCleanState };
    syncWidgetMode();
  }

  /* ------------------- B站动态页：抖音主播开播无缝置顶 ------------------- */

  const EV_DY_RADAR_SYNC = 'bDyRadar:sync';
  const EV_DY_RADAR_REQ = 'bDyRadar:request';
  const DY_RADAR_STYLE_ID = 'blq-dy-radar-style';

  let dyRadarItems = [];
  let dyRadarRendering = false;
  let dyRadarObs = null;

  function injectDyRadarStyle() {
    if (!document.documentElement || document.getElementById(DY_RADAR_STYLE_ID)) return;
    document.documentElement.appendChild(h('style', null, {
      id: DY_RADAR_STYLE_ID,
      textContent: [
        '.blq-dy-live-item .bili-dyn-live-users__item__living,',
        '.blq-dy-live-item .bili-dyn-live-users__item__living::before{background-color:#fe2c55!important}',
        '.blq-dy-live-item .bili-dyn-live-users__item__face img{width:100%;height:100%;object-fit:cover;border-radius:50%;display:block}',
      ].join(''),
    }));
  }

  function buildDyLiveRow(item) {
    const img = document.createElement('img');
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    img.alt = item.nickname || '';
    if (item.avatar) img.src = item.avatar;

    const pic = h('picture', null, { class: 'b-img__inner' }, img);
    const bImg = h('div', null, { class: 'b-img--face b-img' }, pic);
    const face = h('div', null, { class: 'bili-dyn-live-users__item__face' }, bImg);
    const living = h('div', null, { class: 'bili-dyn-live-users__item__living' });
    const left = h('div', null, { class: 'bili-dyn-live-users__item__left' }, face, living);

    const uname = h('div', null, { class: 'bili-dyn-live-users__item__uname bili-ellipsis', textContent: item.nickname || '抖音主播' });
    const title = h('div', null, { class: 'bili-dyn-live-users__item__title bili-ellipsis', textContent: item.title || '正在直播' });
    const right = h('div', null, { class: 'bili-dyn-live-users__item__right' }, uname, title);

    return h('div', null, {
      class: 'bili-dyn-live-users__item blq-dy-live-item',
      title: `${item.nickname} - ${item.title || '点击进入抖音直播间'}`,
      on: {
        click: (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
        },
      },
    }, left, right);
  }

  function renderDyRadarList() {
    if (!isBiliDynHost() || window.top !== window || dyRadarRendering) return;
    const liveList = dyRadarItems.filter((it) => it && it.isLive);

    let wrap = $('.bili-dyn-live-users:not([data-blq-fallback])');
    const fb = $('.bili-dyn-live-users[data-blq-fallback]');
    if (wrap && fb) fb.remove();

    if (!wrap) {
      if (!liveList.length) { if (fb) fb.remove(); return; }
      wrap = fb;
      if (!wrap) {
        const aside = $('.bili-dyn-home--member aside.left') || $('aside.left');
        if (!aside) return;
        wrap = h('div', null, { class: 'bili-dyn-live-users', 'data-blq-fallback': '1' },
          h('div', null, { class: 'bili-dyn-live-users__header' },
            h('div', null, { class: 'bili-dyn-live-users__title' }, ' 正在直播 ', h('span', null, { textContent: '0', 'data-blq-orig': '0' }))),
          h('div', null, { class: 'bili-dyn-live-users__body' })
        );
        aside.appendChild(wrap);
      }
    }

    const body = wrap.querySelector('.bili-dyn-live-users__body');
    if (!body) return;

    dyRadarRendering = true;
    try {
      injectDyRadarStyle();
      for (const old of body.querySelectorAll('.blq-dy-live-item')) old.remove();

      if (liveList.length) {
        const frag = document.createDocumentFragment();
        for (const it of liveList) frag.appendChild(buildDyLiveRow(it));
        body.insertBefore(frag, body.firstChild);
      }

      const countSpan = wrap.querySelector('.bili-dyn-live-users__title span');
      if (countSpan) {
        const curNum = parseInt((countSpan.textContent || '').trim(), 10);
        const lastWritten = parseInt(countSpan.getAttribute('data-blq-last') || '', 10);
        let orig = parseInt(countSpan.getAttribute('data-blq-orig') || '', 10);
        if (isNaN(orig) || (!isNaN(curNum) && !isNaN(lastWritten) && curNum !== lastWritten)) {
          orig = isNaN(curNum) ? 0 : curNum;
          countSpan.setAttribute('data-blq-orig', String(orig));
        }
        const nextNum = orig + liveList.length;
        countSpan.textContent = String(nextNum);
        countSpan.setAttribute('data-blq-last', String(nextNum));
      }

      if (!dyRadarObs) {
        dyRadarObs = new MutationObserver(() => {
          if (dyRadarRendering) return;
          const liveNow = dyRadarItems.filter((it) => it && it.isLive);
          const curBody = $('.bili-dyn-live-users:not([data-blq-fallback]) .bili-dyn-live-users__body');
          if (!curBody) return;
          const existing = curBody.querySelectorAll('.blq-dy-live-item').length;
          if (existing !== liveNow.length) renderDyRadarList();
        });
        dyRadarObs.observe(body, { childList: true });
      }
    } finally {
      dyRadarRendering = false;
    }
  }

  function initBiliDynRadar() {
    if (!isBiliDynHost() || window.top !== window) return;
    window.addEventListener(EV_DY_RADAR_SYNC, (e) => {
      dyRadarItems = Array.isArray(e && e.detail && e.detail.items) ? e.detail.items : [];
      renderDyRadarList();
    });
    const req = (force = false) => window.dispatchEvent(new CustomEvent(EV_DY_RADAR_REQ, { detail: { force } }));
    req(false);
    // 等待 B 站动态区异步渲染完成后补刷一次 DOM
    setTimeout(renderDyRadarList, 1200);
    setTimeout(renderDyRadarList, 3000);
    setInterval(() => {
      if (document.visibilityState === 'visible') req(false);
    }, 120_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') req(false);
    });
  }

  /* ------------------- 启动与调度 ------------------- */

  const startSession = () => {
    const token = ++sessionToken;
    if (isBiliLiveHost()) applyBiliBestQuality(token);
    else if (isDouyinRoom()) applyDouyinBestQuality(token);
  };

  function watchUrlChange(onChange) {
    const check = () => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      onChange();
    };
    for (const fn of ['pushState', 'replaceState']) {
      try {
        const orig = history[fn];
        if (typeof orig === 'function') {
          history[fn] = function (...args) {
            const ret = orig.apply(this, args);
            setTimeout(check, 0);
            return ret;
          };
        }
      } catch {}
    }
    window.addEventListener('popstate', check);
    return check;
  }

  window.addEventListener(EV_SETTING, (e) => {
    const d = e && e.detail;
    if (!d) return;
    if (d.mascotUrl && d.mascotUrl !== mascotUrl) {
      mascotUrl = d.mascotUrl;
      if (widgetRefs) { applyMascot(widgetRefs.headImg); applyMascot(widgetRefs.fabImg); }
    }
    const next = !!d.enabled;
    if (next !== enabled) {
      enabled = next;
      sessionToken++;
      if (enabled) startSession();
    }
  });

  if (isDouyinLiveHost()) {
    document.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-e2e="quality-selector"]')) {
        userPickedDouyinQuality = true;
      }
    }, true);
  }

  if (window.top === window) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureWidget, { once: true });
    else ensureWidget();
  }

  if (isBiliLiveHost()) {
    installToastGuard();
    try { bagEnabled = localStorage.getItem(BAG_KEY) !== '0'; } catch { bagEnabled = true; }
    ensureWidget();
    scanBag();
    startSession();
    const checkUrl = watchUrlChange(() => { ensureWidget(); if (enabled) startSession(); });
    setInterval(() => {
      if (document.hidden) return;
      checkUrl();
      ensureWidget();
      scanBag();
    }, 2500);
    window.addEventListener('pageshow', (e) => { if (e.persisted && enabled) startSession(); });
  } else if (isDouyinLiveHost()) {
    dyCleanEnabled = loadDyCleanEnabled();
    // document_start 阶段抢先写入净化样式与屏蔽特效偏好，避免首屏闪烁
    applyDyClean(true);
    ensureWidget();
    startSession();
    setTimeout(() => { syncDyEffectSwitch(true, false); collapseDyChatIfOpen(false); }, 600);
    setTimeout(() => { syncDyEffectSwitch(true, false); collapseDyChatIfOpen(false); }, 1800);
    const checkUrl = watchUrlChange(() => {
      dyChatCollapsedUrl = '';
      dyEffectSyncedUrl = '';
      ensureWidget();
      applyDyClean(true);
      if (enabled) startSession();
    });
    setInterval(() => {
      if (document.hidden) return;
      checkUrl();
      ensureWidget();
      if (dyCleanEnabled && isDouyinRoom()) {
        injectDyCleanStyle();
        syncDyEffectSwitch(true, false);
        collapseDyChatIfOpen(false);
      }
    }, 3000);
    window.addEventListener('pageshow', (e) => { if (e.persisted && enabled) startSession(); });
  } else if (window.top === window) {
    if (isBiliDynHost()) initBiliDynRadar();
    setInterval(() => {
      if (document.hidden) return;
      ensureWidget();
      if (isBiliDynHost() && dyRadarItems.some((it) => it && it.isLive)) {
        const body = $('.bili-dyn-live-users:not([data-blq-fallback]) .bili-dyn-live-users__body');
        if (body && !body.querySelector('.blq-dy-live-item')) renderDyRadarList();
      }
    }, 5000);
  }
})();
