const toggle = document.getElementById('toggle');
const state = document.getElementById('state');
const audioEl = document.getElementById('audio-device');
const resetBtn = document.getElementById('reset-audio');
const dyListEl = document.getElementById('dy-list');
const dyInput = document.getElementById('dy-input');
const dyAddBtn = document.getElementById('dy-add-btn');
const dyRefreshBtn = document.getElementById('dy-refresh');
const dyMsgEl = document.getElementById('dy-msg');

const renderEnabled = (v) => {
  toggle.checked = v;
  state.textContent = v ? '已启用' : '已停用';
};

const renderAudio = (pref) => {
  const custom = pref && !pref.isDefault && pref.label;
  audioEl.textContent = custom ? `当前：${pref.label}` : '当前：跟随系统默认';
  resetBtn.style.display = custom ? 'inline-block' : 'none';
};

const setDyMsg = (text, color = '#888') => {
  dyMsgEl.textContent = text || '';
  dyMsgEl.style.color = color;
};

function renderDyList(items) {
  dyListEl.textContent = '';
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'tip';
    empty.textContent = '暂无监控主播，粘贴抖音主页或直播间链接即可添加。';
    dyListEl.appendChild(empty);
    return;
  }
  for (const it of list) {
    const row = document.createElement('div');
    row.className = 'dy-item';

    const dot = document.createElement('span');
    dot.className = 'dy-dot' + (it.isLive ? ' live' : '');

    const info = document.createElement('div');
    info.className = 'dy-info';
    info.title = it.isLive ? `点击前往直播间：${it.title || ''}` : '当前未开播，点击打开主页/直播间';
    info.addEventListener('click', () => {
      if (it.url) chrome.tabs.create({ url: it.url });
    });

    const name = document.createElement('div');
    name.className = 'dy-name';
    name.textContent = it.nickname || it.webRid || '抖音主播';

    const sub = document.createElement('div');
    sub.className = 'dy-sub' + (it.isLive ? ' live' : '');
    sub.textContent = it.isLive ? `直播中 · ${it.title || '进入直播间'}` : '未开播';

    info.append(name, sub);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'dy-del';
    del.title = '移除监控';
    del.textContent = '×';
    del.addEventListener('click', () => {
      del.disabled = true;
      chrome.runtime.sendMessage({ type: 'dyLive:remove', id: it.id }, (res) => {
        if (res && res.ok && res.cache) {
          renderDyList(res.cache.items);
          setDyMsg(`已移除「${it.nickname || '该主播'}」`);
        }
      });
    });

    row.append(dot, info, del);
    dyListEl.appendChild(row);
  }
}

function loadDyLive(force = false) {
  if (force) setDyMsg('正在检测开播状态…');
  chrome.runtime.sendMessage({ type: 'dyLive:get', force }, (res) => {
    if (chrome.runtime && chrome.runtime.lastError) {
      setDyMsg('后台服务唤醒中，请重试', '#d94c76');
      return;
    }
    if (res && res.ok && res.cache) {
      renderDyList(res.cache.items);
      const liveCnt = res.cache.items.filter((x) => x.isLive).length;
      if (force) setDyMsg(`已刷新：${liveCnt} 位正在直播`, '#2b9348');
    }
  });
}

chrome.storage.local.get({ enabled: true, audioOutput: null, dyLiveCache: null }, (d) => {
  renderEnabled(d.enabled !== false);
  renderAudio(d.audioOutput);
  if (d.dyLiveCache && Array.isArray(d.dyLiveCache.items)) renderDyList(d.dyLiveCache.items);
  loadDyLive(false);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if ('enabled' in changes) renderEnabled(changes.enabled.newValue !== false);
  if ('audioOutput' in changes) renderAudio(changes.audioOutput.newValue);
  if ('dyLiveCache' in changes && changes.dyLiveCache.newValue) {
    renderDyList(changes.dyLiveCache.newValue.items);
  }
});

toggle.addEventListener('change', () => {
  chrome.storage.local.set({ enabled: toggle.checked });
  renderEnabled(toggle.checked);
});

resetBtn.addEventListener('click', () => {
  const pref = { isDefault: true, label: '', normLabel: '', ids: {}, updatedAt: Date.now() };
  chrome.storage.local.set({ audioOutput: pref });
  renderAudio(pref);
});

dyRefreshBtn.addEventListener('click', () => loadDyLive(true));

async function handleAdd() {
  const val = dyInput.value.trim();
  if (!val) return;
  dyAddBtn.disabled = true;
  setDyMsg('正在识别主播信息…');
  chrome.runtime.sendMessage({ type: 'dyLive:add', input: val }, (res) => {
    dyAddBtn.disabled = false;
    if (res && res.ok) {
      dyInput.value = '';
      if (res.cache) renderDyList(res.cache.items);
      setDyMsg(`✓ 已添加「${res.added.nickname}」`, '#2b9348');
    } else {
      setDyMsg((res && res.error) || '添加失败，请检查链接格式', '#d94c76');
    }
  });
}

dyAddBtn.addEventListener('click', handleAdd);
dyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleAdd(); });
