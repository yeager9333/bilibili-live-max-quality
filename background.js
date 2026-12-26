/**
 * 后台服务（MV3 Service Worker）：跨站监控抖音主播开播状态，供 B 站动态页与弹窗共用。
 * 策略：优先用极轻量的 webcast/user（约 9KB，零签名）判定 own_room 是否存在；
 * 仅当开播时再调 webcast.amemv.com/webcast/room/reflow/info 取实时标题与 web_rid。
 */
'use strict';

const CACHE_TTL = 90_000;

const DEFAULT_MONITORS = [
  {
    id: 'sec:MS4wLjABAAAAh3_6X73nLN5FBUYwgIZW5jYeR77h9ZBIZgBUNC2pF-IQW50wYVEyNSXewxhWF4Ao',
    secUid: 'MS4wLjABAAAAh3_6X73nLN5FBUYwgIZW5jYeR77h9ZBIZgBUNC2pF-IQW50wYVEyNSXewxhWF4Ao',
    webRid: '458897981613',
    nickname: 'APEX-QQ (皮蛋）',
  },
  {
    id: 'sec:MS4wLjABAAAAaoYUNJi82Mhr18J0eirDuaSN0gchG1bC3CTI0APKjDU',
    secUid: 'MS4wLjABAAAAaoYUNJi82Mhr18J0eirDuaSN0gchG1bC3CTI0APKjDU',
    webRid: '',
    nickname: '琴酒ouo',
  },
  {
    id: 'sec:MS4wLjABAAAApvIAENK774nWfkbqi75SPYKVFaZfIjkmBcE-nW7U49Lw1DbZ40ofnb2yfRBLaBR1',
    secUid: 'MS4wLjABAAAApvIAENK774nWfkbqi75SPYKVFaZfIjkmBcE-nW7U49Lw1DbZ40ofnb2yfRBLaBR1',
    webRid: '',
    nickname: '冷爵9',
  },
  {
    id: 'sec:MS4wLjABAAAAq8t54G5aDc5uO0Xj4QqCr9Ck35Rx9_YYH6kyrsO4gt9OMhXOzkA5Qd35Q6s4xKZu',
    secUid: 'MS4wLjABAAAAq8t54G5aDc5uO0Xj4QqCr9Ck35Rx9_YYH6kyrsO4gt9OMhXOzkA5Qd35Q6s4xKZu',
    webRid: '',
    nickname: '小皮蛋ouo',
  },
];

let inflight = null;

function parseMonitorInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const secMatch = s.match(/MS4wLjAB[A-Za-z0-9_-]{20,}/);
  const ridParam = s.match(/[?&]live_web_rid=(\d{5,20})/);
  const ridPath = s.match(/live\.douyin\.com\/(\d{5,20})/);
  const pureRid = /^\d{5,20}$/.test(s) ? s : '';
  const secUid = secMatch ? secMatch[0] : '';
  const webRid = (ridParam && ridParam[1]) || (ridPath && ridPath[1]) || pureRid || '';
  if (!secUid && !webRid) return null;
  return {
    id: secUid ? `sec:${secUid}` : `rid:${webRid}`,
    secUid,
    webRid,
    nickname: webRid ? `抖音 ${webRid}` : '抖音主播',
  };
}

async function fetchJson(url, withCreds = false) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 7000);
  try {
    const r = await fetch(url, {
      credentials: withCreds ? 'include' : 'omit',
      signal: ac.signal,
    });
    if (!r.ok) return null;
    const txt = await r.text();
    return txt ? JSON.parse(txt) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(tm);
  }
}

async function resolveSecUidFromWebRid(webRid) {
  // 1) 尝试借助已有 Cookie 查 enter 接口
  const j = await fetchJson(
    `https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&enter_from=web_live&web_rid=${encodeURIComponent(webRid)}`,
    true
  );
  if (j && j.status_code === 0 && j.data) {
    const room = j.data.data && j.data.data[0];
    const u = (room && room.owner) || j.data.user || {};
    const isLive = j.data.room_status === 0 && room && room.status === 2;
    return {
      secUid: u.sec_uid || '',
      webRid,
      nickname: u.nickname || '',
      avatar: (u.avatar_thumb && u.avatar_thumb.url_list && u.avatar_thumb.url_list[0]) || '',
      isLive: !!isLive,
      title: (room && room.title) || '',
      roomId: (room && room.id_str) || '',
      url: `https://live.douyin.com/${webRid}`,
    };
  }
  // 2) 兜底直拉直播间 HTML 提取 sec_uid 与开播状态
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 7000);
  try {
    const r = await fetch(`https://live.douyin.com/${encodeURIComponent(webRid)}`, { credentials: 'include', signal: ac.signal });
    if (!r.ok) return null;
    const txt = await r.text();
    const sec = (txt.match(/\\?"sec_uid\\?":\\?"(MS4wLjAB[A-Za-z0-9_-]{20,})\\?"/) || [])[1] || '';
    const nick = (txt.match(/\\?"nickname\\?":\\?"([^"\\]{1,40})\\?"/) || [])[1] || '';
    const st = (txt.match(/\\?"status\\?":(\d)/) || [])[1];
    return { secUid: sec, webRid, nickname: nick, avatar: '', isLive: st === '2', title: '', roomId: '', url: `https://live.douyin.com/${webRid}` };
  } catch {
    return null;
  } finally {
    clearTimeout(tm);
  }
}

async function queryOne(m, prevItem) {
  let { id, secUid, webRid, nickname, avatar } = m;
  let isLive = false;
  let title = '';
  let roomId = '';

  if (!secUid && webRid) {
    const resolved = await resolveSecUidFromWebRid(webRid);
    if (resolved) {
      if (resolved.secUid) secUid = resolved.secUid;
      if (resolved.nickname) nickname = resolved.nickname;
      if (resolved.avatar) avatar = resolved.avatar;
      if (!secUid) {
        return {
          id, secUid, webRid, nickname, avatar,
          isLive: resolved.isLive,
          title: resolved.title,
          roomId: resolved.roomId,
          url: resolved.url,
        };
      }
    }
  }

  if (secUid) {
    const uRes = await fetchJson(
      `https://live.douyin.com/webcast/user/?aid=6383&sec_target_uid=${encodeURIComponent(secUid)}`
    );
    if (uRes && uRes.status_code === 0 && uRes.data) {
      const d = uRes.data;
      if (d.nickname) nickname = d.nickname;
      const av = d.avatar_thumb && d.avatar_thumb.url_list && d.avatar_thumb.url_list[0];
      if (av) avatar = av;
      if (d.web_rid) webRid = String(d.web_rid);
      const ridList = d.own_room && d.own_room.room_ids_str;
      roomId = Array.isArray(ridList) && ridList[0] ? String(ridList[0]) : '';

      if (roomId) {
        isLive = true;
        // 同一场直播（roomId 未变化）直接复用上次拉取的标题与 webRid，省去 64KB reflow 重复请求
        const canReuse = prevItem && prevItem.isLive && prevItem.roomId === roomId && prevItem.title && (prevItem.webRid || webRid);
        if (canReuse) {
          title = prevItem.title;
          webRid = webRid || prevItem.webRid;
        } else {
          const rRes = await fetchJson(
            `https://webcast.amemv.com/webcast/room/reflow/info/?type_id=0&live_id=1&room_id=${encodeURIComponent(roomId)}&sec_user_id=${encodeURIComponent(secUid)}&app_id=1128`
          );
          const room = rRes && rRes.status_code === 0 && rRes.data && rRes.data.room;
          if (room) {
            isLive = room.status === 2;
            if (room.title) title = room.title;
            if (room.owner && room.owner.web_rid) webRid = String(room.owner.web_rid);
            if (room.owner && room.owner.nickname) nickname = room.owner.nickname;
            const rav = room.owner && room.owner.avatar_thumb && room.owner.avatar_thumb.url_list && room.owner.avatar_thumb.url_list[0];
            if (rav) avatar = rav;
          }
        }
      }
    }
  }

  const targetRid = webRid || roomId;
  return {
    id,
    secUid: secUid || '',
    webRid: webRid || '',
    roomId,
    nickname: nickname || (webRid ? `抖音 ${webRid}` : '抖音主播'),
    avatar: avatar || '',
    isLive,
    title: title || (isLive ? '正在抖音直播' : ''),
    url: targetRid ? `https://live.douyin.com/${targetRid}` : (secUid ? `https://www.douyin.com/user/${secUid}` : 'https://live.douyin.com/'),
  };
}

function getStorage(defaults) {
  return new Promise((resolve) => chrome.storage.local.get(defaults, resolve));
}

function setStorage(obj) {
  return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}

async function ensureMonitors() {
  const { dyMonitors } = await getStorage({ dyMonitors: null });
  if (Array.isArray(dyMonitors)) return dyMonitors;
  await setStorage({ dyMonitors: DEFAULT_MONITORS });
  return DEFAULT_MONITORS;
}

async function refreshAll(force = false) {
  const monitors = await ensureMonitors();
  const { dyLiveCache } = await getStorage({ dyLiveCache: null });

  if (!force && dyLiveCache && Array.isArray(dyLiveCache.items) && Date.now() - (dyLiveCache.updatedAt || 0) < CACHE_TTL) {
    return dyLiveCache;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const prevMap = new Map(((dyLiveCache && dyLiveCache.items) || []).map((x) => [x.id, x]));
      const items = await Promise.all(monitors.map((m) => queryOne(m, force ? null : prevMap.get(m.id))));
      // 顺手把新解析到的 secUid / webRid / nickname / avatar 写回列表，加速后续查询
      let dirty = false;
      const nextMonitors = monitors.map((m, i) => {
        const it = items[i];
        if (!it) return m;
        const updated = {
          id: m.id,
          secUid: it.secUid || m.secUid || '',
          webRid: it.webRid || m.webRid || '',
          nickname: it.nickname || m.nickname || '',
          avatar: it.avatar || m.avatar || '',
        };
        if (updated.secUid !== m.secUid || updated.webRid !== m.webRid || updated.nickname !== m.nickname || updated.avatar !== m.avatar) {
          dirty = true;
        }
        return updated;
      });
      const cache = { items, updatedAt: Date.now() };
      await setStorage(dirty ? { dyMonitors: nextMonitors, dyLiveCache: cache } : { dyLiveCache: cache });
      return cache;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

chrome.runtime.onInstalled.addListener(() => { ensureMonitors(); });

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'dyLive:get') {
    refreshAll(!!msg.force).then(
      (cache) => sendResponse({ ok: true, cache }),
      (e) => sendResponse({ ok: false, error: String(e) })
    );
    return true;
  }

  if (msg.type === 'dyLive:add') {
    (async () => {
      const parsed = parseMonitorInput(msg.input);
      if (!parsed) return { ok: false, error: '无法识别抖音主页链接、直播间链接或房间号' };
      const monitors = await ensureMonitors();
      const probed = await queryOne(parsed);
      const normId = probed.secUid ? `sec:${probed.secUid}` : parsed.id;
      const exists = monitors.some((m) =>
        m.id === normId || (probed.secUid && m.secUid === probed.secUid) || (probed.webRid && m.webRid === probed.webRid)
      );
      if (exists) return { ok: false, error: `「${probed.nickname}」已在监控列表中` };
      const entry = {
        id: normId,
        secUid: probed.secUid || parsed.secUid || '',
        webRid: probed.webRid || parsed.webRid || '',
        nickname: probed.nickname || parsed.nickname,
        avatar: probed.avatar || '',
      };
      await setStorage({ dyMonitors: [...monitors, entry] });
      const cache = await refreshAll(true);
      return { ok: true, added: entry, cache };
    })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === 'dyLive:remove') {
    (async () => {
      const monitors = await ensureMonitors();
      const next = monitors.filter((m) => m.id !== msg.id);
      await setStorage({ dyMonitors: next });
      const cache = await refreshAll(true);
      return { ok: true, cache };
    })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});
