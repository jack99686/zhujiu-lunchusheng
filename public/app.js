'use strict';
/* 煮酒论出生 · 前端（无框架，轮询同步） */

const S = {
  token: localStorage.getItem('zj_token') || '',
  code: localStorage.getItem('zj_code') || '',
  name: localStorage.getItem('zj_name') || '',
  st: null,
  cards: null,
  sel: null,            // { cardId, targets: [], guess, choice }
  respondObj: null,     // objection 选转移目标
  timer: null,
  stream: null,
  haoxiSeen: new Set(),
  haoxiQueue: [],
  haoxiBusy: false,
  haoxiPending: null,
  haoxiInit: false,
  busy: false,
  dismissEnded: false,
  lastSig: '',
  storyVoteShownFor: null,
  fxId: null,
  fxTimer: null
};

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

/* ───────── 音效 ───────── */
const audioMap = {};      // base -> [url]
const audioCache = {};    // url -> Audio
let bgmStarted = false;

function groupAudio(files) {
  for (const f of files || []) {
    const base = f.replace(/\.(mp3|ogg|wav)$/i, '').replace(/-\d+$/, '');
    if (!audioMap[base]) audioMap[base] = [];
    audioMap[base].push('/audio/' + encodeURIComponent(f));
  }
}

function sfx(name, vol) {
  const list = audioMap[name];
  if (!list || !list.length) return;
  const url = list[Math.floor(Math.random() * list.length)];
  try {
    let a = audioCache[url];
    if (!a) {
      a = new Audio(url);
      a.preload = 'auto';
      a.volume = vol == null ? 0.55 : vol;
      audioCache[url] = a;
    }
    a.currentTime = 0;
    a.play().catch(() => {});
  } catch (_) { /* ignore */ }
}

function startBgm() {
  if (bgmStarted) return;
  bgmStarted = true;
  const list = audioMap.bgm;
  if (!list || !list.length) return;
  try {
    const a = new Audio(list[0]);
    a.loop = true;
    a.volume = 0.22;
    a.play().catch(() => {});
  } catch (_) { /* ignore */ }
}

/* ───────── 小工具 ───────── */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, ok) {
  toastEl.textContent = msg;
  toastEl.className = 'toast' + (ok ? ' ok' : '');
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

async function api(path, body) {
  const opts = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await fetch('/api/' + path, { ...opts, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    throw new Error(err.name === 'AbortError' ? '网络超时，请重试' : '网络不稳定，请求没发出去');
  }
  clearTimeout(timer);
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || '请求失败了');
  return data;
}

function setSession(token, code) {
  S.token = token; S.code = code;
  localStorage.setItem('zj_token', token);
  localStorage.setItem('zj_code', code);
}

function clearSession() {
  S.token = ''; S.code = ''; S.st = null; S.sel = null; S.lastSig = '';
  S.haoxiSeen = new Set(); S.haoxiQueue = []; S.haoxiBusy = false; S.haoxiPending = null; S.haoxiInit = false;
  if (S.stream) { try { S.stream.close(); } catch (_) { /* ignore */ } S.stream = null; }
  localStorage.removeItem('zj_token');
  localStorage.removeItem('zj_code');
}

function findMyCard(id) {
  if (!S.st || !S.st.me) return null;
  return [...S.st.me.hand.sheng, ...S.st.me.hand.hairen].find((c) => c.id === id) || null;
}

function cardMeta(id) {
  return S.cards ? S.cards.find((c) => c.id === id) : null;
}

function hasArt(id) {
  const m = cardMeta(id);
  return !!(m && m.art);
}

function aliveOthers() {
  if (!S.st) return [];
  return S.st.players.filter((p) => p.alive && p.id !== S.st.youId);
}

/* ───────── 启动 ───────── */
async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.get('room')) S.code = q.get('room').toUpperCase();
  try {
    const r = await api('cards');
    S.cards = r.cards;
  } catch (_) { /* 没拿到牌表也能玩 */ }
  try {
    const a = await api('audio');
    groupAudio(a.files);
  } catch (_) { /* 没音效也能玩 */ }
  if (S.token) {
    try { await refresh(); return; } catch (_) { clearSession(); }
  }
  render();
}

function applyState(st) {
  const prev = S.st;
  S.st = st;
  S.code = st.code;
  localStorage.setItem('zj_code', st.code);
  if (prev) {
    if (prev.round !== st.round) sfx('round', 0.5);
    if (!prev.reveal && st.reveal) sfx('play');
    if (prev.reveal && st.reveal && prev.reveal.stage === 'back' && st.reveal.stage === 'window') {
      sfx('flip');
      if ((st.reveal.targetIds || []).includes(st.youId)) sfx('target');
    }
    const e = st.lastEffect;
    if (e && (!prev.lastEffect || prev.lastEffect.id !== e.id)
        && (!e.ts || Date.now() - e.ts < 4000)) {
      if (e.kind === 'death' || e.deaths > 0) {
        /* 出局音效交给 showEffect，与大字同时触发 */
      } else if (e.outcome === '被反制' || e.countered) sfx('counter');
      else sfx('resolve');
    }
    if (prev.phase !== 'ended' && st.phase === 'ended') sfx(st.noWinner ? 'end' : 'win');
  }
  const feed = st.haoxiFeed || [];
  if (!S.haoxiInit) {
    for (const e of feed) S.haoxiSeen.add(e.id);
    S.haoxiInit = true;
  }
  const fresh = feed.filter((e) => !S.haoxiSeen.has(e.id));
  for (const e of fresh) {
    S.haoxiSeen.add(e.id);
    S.haoxiQueue.push(e);
  }
  if (fresh.length) {
    if (st.lastEffect) S.haoxiPending = st.lastEffect;
  } else if (!S.haoxiBusy && !S.haoxiQueue.length) {
    showEffect(st.lastEffect);
  }
  pumpHaoxi();
  if (st.phase !== 'ended') S.dismissEnded = false;
  if (S.sel && !findMyCard(S.sel.cardId)) S.sel = null;

  const lastLog = st.log && st.log.length ? st.log[st.log.length - 1].seq : 0;
  const sig = [st.phase, st.round, st.turn, lastLog,
    st.pending ? st.pending.id + ':' + st.pending.answered.length : 'x',
    st.reveal ? st.reveal.id + ':' + st.reveal.stage : 'x'].join('|');
  if (sig !== S.lastSig) {
    S.lastSig = sig;
    render();
  }
  startStream();
}

async function refresh() {
  if (!S.token) return render();
  try {
    const st = await api('state?token=' + encodeURIComponent(S.token));
    applyState(st);
  } catch (err) {
    if (/会话失效/.test(err.message)) {
      clearSession(); render(); toast('会话失效了，请重新加入');
    } else {
      toast(err.message);
    }
  }
}

function pumpHaoxi() {
  if (S.haoxiBusy) return;
  const ev = S.haoxiQueue.shift();
  if (!ev) {
    if (S.haoxiPending) {
      const e = S.haoxiPending;
      S.haoxiPending = null;
      showEffect(e);
    }
    return;
  }
  S.haoxiBusy = true;
  const el = document.createElement('div');
  el.className = 'haoxi-fx';
  el.innerHTML = `<div class="hx-cards">
      <img class="hx-back" src="/img/backs/back-haoxi.jpg" alt="">
      <img class="hx-face" src="/img/cards/${ev.cardId}.jpg" alt="">
    </div>
    <div class="hx-title">${esc(ev.victimName)} 抽到【${esc(ev.name)}】</div>
    <div class="hx-text">${esc(ev.text || '')}</div>`;
  const face = el.querySelector('.hx-face');
  if (face) face.onerror = function () { this.style.display = 'none'; };
  document.body.appendChild(el);
  setTimeout(() => el.classList.add('flip'), 700);
  setTimeout(() => {
    el.remove();
    S.haoxiBusy = false;
    pumpHaoxi();
  }, 1900);
}

let streamRetry = null;
function startStream() {
  if (!S.token) return;
  if (S.stream && S.stream.readyState === 2) S.stream = null;
  if (S.stream) return;
  if (typeof EventSource === 'undefined') return;
  try {
    const es = new EventSource('/api/events?token=' + encodeURIComponent(S.token));
    S.stream = es;
    es.onmessage = (ev) => {
      stopPolling();
      try { applyState(JSON.parse(ev.data)); } catch (_) { /* ignore */ }
    };
    es.onopen = () => { stopPolling(); };
    es.onerror = () => {
      // 浏览器会自动重连；期间用轮询兜底
      startPolling();
    };
  } catch (_) {
    S.stream = null;
    startPolling();
  }
}

function stopPolling() {
  if (S.timer) {
    clearInterval(S.timer);
    S.timer = null;
  }
}

function startPolling() {
  if (S.timer) return;
  S.timer = setInterval(() => {
    if (document.hidden || S.busy) return;
    refresh();
  }, 1200);
}

/* ───────── 渲染 ───────── */
function render() {
  if (!S.st) { app.innerHTML = introHtml(); bindOnce(); return; }
  if (S.st.phase === 'lobby') { app.innerHTML = lobbyHtml(); bindOnce(); startPolling(); return; }
  app.innerHTML = boardHtml() + sheetHtml() + pendingHtml() + setupHtml() + revealHtml() + endedHtml();
  bindOnce();
  startPolling();
  const log = document.querySelector('.logbox');
  if (log) log.scrollTop = log.scrollHeight;
  syncStoryTimer();
  syncRevealTimer();
  syncReviewTimer();
}

let bound = false;
function bindOnce() {
  if (bound) return;
  bound = true;
  app.addEventListener('click', onClick);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.token) refresh();
  });
}

/* ───────── 首页 ───────── */
function introHtml() {
  return `
  <div class="intro">
    <div class="logo">煮酒论出生</div>
    <div class="logo-sub">一桌人，三副牌。<br>谁先破防，谁先出局。</div>

    <div class="intro-card">
      <h3>开一桌</h3>
      <input id="nameInput" class="input" maxlength="12" placeholder="你的名字" value="${esc(S.name)}" />
      <div style="height:10px"></div>
      <button class="btn block" data-act="create">创建房间</button>
    </div>

    <div class="divider">或者加入别人的桌</div>

    <div class="intro-card">
      <div class="row">
        <input id="codeInput" class="input" maxlength="4" placeholder="房间号，如 7K2M" value="${esc(S.code)}" style="text-transform:uppercase;letter-spacing:.2em" />
        <button class="btn" data-act="join" style="flex:0 0 88px">加入</button>
      </div>
      <p class="hint">朋友把链接发你，直接点开就能进。</p>
    </div>
  </div>`;
}

/* ───────── 大厅 ───────── */
function lobbyHtml() {
  const st = S.st;
  const isHost = st.isHost;
  const canStart = isHost && st.players.length >= 2;
  const rows = st.players.map((p) => `
    <div class="player-row">
      <div class="avatar">${esc(p.name.slice(0, 1))}</div>
      <div class="pname">${esc(p.name)}${p.id === st.youId ? '（你）' : ''}</div>
      ${p.id === st.hostId ? '<span class="badge host">房主</span>' : ''}
      ${p.isBot ? '<span class="badge bot">人机</span>' : ''}
      ${p.connected === false && !p.isBot ? '<span class="badge off">离线</span>' : ''}
    </div>`).join('');

  return `
  <div class="lobby">
    <div class="lobby-top">
      <button class="btn small ghost" data-act="leave">← 退出房间</button>
    </div>
    <div class="lobby-head">
      <div class="kicker">房间号</div>
      <div class="room-code">${esc(st.code)}</div>
      <button class="btn small ghost" data-act="copy-link">复制邀请链接</button>
      ${st.isHost && (st.lanUrls || []).length ? `<p class="hint">同一 Wi-Fi 可改用局域网地址：${st.lanUrls.slice(0, 2).map((u) => `<b>${esc(u)}</b>`).join(' / ')}</p>` : ''}
    </div>

    <div class="lobby-players">
      ${rows}
      ${st.players.length < 2 ? '<p class="hint" style="text-align:center">再等一个人，或者加几个人机就能开局</p>' : ''}
    </div>

    <div class="lobby-foot">
      ${isHost
        ? `<div class="setting-row">
             <span>反制窗口</span>
             <select class="input" id="responseMs">
               ${[500, 1000, 2000, 3000, 5000].map((ms) => `<option value="${ms}" ${st.settings.responseMs === ms ? 'selected' : ''}>${(ms / 1000).toFixed(1)} 秒</option>`).join('')}
             </select>
           </div>`
        : `<div class="hint" style="text-align:center">反制窗口 ${(st.settings.responseMs / 1000).toFixed(1)} 秒</div>`}
      ${isHost ? '<button class="btn ghost block" data-act="add-bots">添加 3 个人机</button>' : ''}
      ${isHost ? '<button class="btn ghost block" data-act="test-death">试听出局音效</button>' : ''}
      <button class="btn block" data-act="start" ${canStart ? '' : 'disabled'}>
        ${isHost ? `开始游戏（${st.players.length}/8）` : '等待房主开始…'}
      </button>
      <p class="hint" style="text-align:center">2–8 人。每轮开始全员按顺位抽牌。</p>
      ${st.demo ? '<p class="hint" style="text-align:center;color:var(--gold)">测试版：【害人精】无效果，第 6 轮结束；【好似】正常结算</p>' : ''}
    </div>
  </div>`;
}

/* ───────── 牌桌 ───────── */
function tableHtml() {
  const st = S.st;
  const me = st.me || {};
  const myTurn = st.isMyTurn && !st.pending && !st.reveal;
  const pendingMine = st.pending && st.pending.canAnswer;

  const chips = st.players.map((p) => {
    const cls = ['pchip'];
    if (!p.alive) cls.push('dead');
    if (p.seat === st.turn && st.phase !== 'ended') cls.push('turn');
    const sc = p.shrink ? Math.max(0.5, 1 - 0.15 * p.shrink.stacks) : 1;
    const pos = (st.order || []).indexOf(p.id);
    const orderNum = pos >= 0 ? pos + 1 : '';
    return `<div class="${cls.join(' ')}" style="--shrink:${sc}">
      <div class="chip-top">
        <span class="chip-avatar">${esc(p.name.slice(0, 1))}</span>
        <span class="pn">${esc(p.name)}${p.id === st.youId ? '·你' : ''}${p.isBot ? ' ·AI' : ''}</span>
      </div>
      <div class="pc">${orderNum ? `顺位 ${orderNum} · ` : ''}${p.alive ? `出生 ${p.shengCount} · 害人 ${p.hairenCount}` : '已出局'}${p.pressure ? ` · 压力×${p.pressure}` : ''}${p.skipNextRoundDraw ? ' · 下轮不抽' : ''}</div>
      ${p.skipped ? '<span class="skip-mark">被束缚</span>' : ''}
    </div>`;
  }).join('');

  let stateText = '';
  let stateCls = 'wait';
  if (st.phase === 'ended') {
    stateText = st.noWinner ? '无人胜利' : (st.demoEnd ? '试玩结束' : '本局结束');
  } else if (st.reveal) {
    stateText = '出牌展示中…';
    stateCls = 'vote';
  } else if (st.pending) {
    stateText = st.pending.canAnswer ? '需要你表态' : '等人表态…';
    stateCls = 'vote';
  } else if (myTurn) {
    stateText = '轮到你了，出牌';
    stateCls = 'mine';
  } else {
    stateText = `等 ${esc(st.turnName || '')} 行动`;
  }

  const shengCards = (me.hand ? me.hand.sheng : []).map((c) => cardHtml(c)).join('');
  const hairenCards = (me.hand ? me.hand.hairen : []).map((c) => cardHtml(c)).join('');
  const lastEvent = st.log && st.log.length ? st.log[st.log.length - 1].text : '';

  const logs = (st.log || []).slice(-40).map((l) => {
    let cls = 'lg';
    if (/💀/.test(l.text)) cls += ' dead';
    else if (/🏆|❓|🗳️|🃏|🎬/.test(l.text)) cls += ' hl';
    return `<div class="${cls}">${esc(l.text)}</div>`;
  }).join('');

  return `
  <div class="table">
    <div class="topbar">
      <div>
        <div class="brand">煮酒论出生</div>
        <div class="round">第 <b>${st.round}</b> 轮 · 房间 ${esc(st.code)}</div>
      </div>
      <div class="deck-counts">
        <span class="deck-pill">出生 <i>${st.decks.sheng}</i></span>
        <span class="deck-pill">害人 <i>${st.decks.hairen}</i></span>
        <span class="deck-pill">好似 <i>${st.decks.haoxi}</i></span>
      </div>
    </div>

    <div class="players-strip">${chips}</div>

    ${st.demo ? '<div class="demo-bar">测试版 · 【害人精】无效果 · 第 6 轮结束 · 【好似】正常结算</div>' : ''}

    <div class="turnbar">
      <span class="who">${myTurn ? '你的回合' : `当前：${esc(st.turnName || '')}`}</span>
      <span class="state ${stateCls}">${stateText}</span>
    </div>

    <div class="event-bar">${esc(lastEvent)}</div>

    ${st.canOpeningPlay ? `<div class="opening-bar">
      <span>第 ${st.round} 轮开始前</span>
      <button class="btn small" data-act="opening-nawo">提前打出【你能把我怎么办呀~】</button>
    </div>` : ''}

    <div class="hand-wrap ${st.reveal ? 'over-reveal' : ''}">
      ${shengCards ? `<div class="hand-label">出生 · ${me.hand.sheng.length} 张</div><div class="hand">${shengCards}</div>` : ''}
      ${hairenCards ? `<div class="hand-label">害人精 · ${me.hand.hairen.length} 张</div><div class="hand">${hairenCards}</div>` : ''}
      ${!shengCards && !hairenCards ? '<div class="empty-hand">手里没牌了，等待抽牌…</div>' : ''}
    </div>

    <div class="table-center">
      <div class="pile sheng"><div class="pile-back" style="background-image:url('/img/backs/back-sheng.jpg')"></div><span>出生 · <b>${st.decks.sheng}</b></span></div>
      <div class="pile hairen"><div class="pile-back" style="background-image:url('/img/backs/back-hairen.jpg')"></div><span>害人精 · <b>${st.decks.hairen}</b></span></div>
      <div class="pile haoxi"><div class="pile-back" style="background-image:url('/img/backs/back-haoxi.jpg')"></div><span>好似 · <b>${st.decks.haoxi}</b></span></div>
    </div>

    <div class="logbox">${logs || '<div class="lg">牌局还没开始记录。</div>'}</div>

    <div class="actionbar">
      <button class="btn ghost" data-act="rules">规则</button>
      ${myTurn
        ? '<button class="btn danger" data-act="pass">认命，抽【好似】</button>'
        : `<button class="btn" data-act="pass" disabled>${st.reveal ? '展示中…' : (st.pending ? '等待表态…' : '还没轮到你')}</button>`}
    </div>
  </div>`;
}

/* ───────── 牌桌布局（中央桌布 + 四周玩家） ───────── */
function seatPositions(n) {
  if (n <= 0) return [];
  if (n === 1) return [{ x: 50, y: 10 }];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (180 + (180 * i) / (n - 1)) * Math.PI / 180;
    out.push({
      x: Math.max(15, Math.min(85, 50 + 36 * Math.cos(a))),
      y: Math.max(10, Math.min(72, 46 + 40 * Math.sin(a)))
    });
  }
  return out;
}

function seatChip(p, x, y) {
  const st = S.st;
  const cls = ['pchip', 'seat'];
  if (!p.alive) cls.push('dead');
  if (p.seat === st.turn && st.phase !== 'ended') cls.push('turn');
  const sc = p.shrink ? Math.max(0.5, 1 - 0.15 * p.shrink.stacks) : 1;
  const pos = (st.order || []).indexOf(p.id);
  const active = (st.tableCards || []).filter((tc) => tc.persistent && tc.targetId === p.id);
  return `<div class="${cls.join(' ')}" data-player="${p.id}" style="left:${x}%;top:${y}%;--shrink:${sc}">
    <div class="chip-top">
      <span class="chip-avatar">${esc(p.name.slice(0, 1))}</span>
      <span class="pn">${esc(p.name)}${p.isBot ? '·AI' : ''}</span>
    </div>
    <div class="pc">${p.alive ? `出生 ${p.shengCount} · 害人 ${p.hairenCount}` : '已出局'}${pos >= 0 ? ` · 顺${pos + 1}` : ''}${p.pressure ? ` · 压${p.pressure}` : ''}</div>
    ${active.length ? `<div class="seat-active">${active.map((tc) => `<img src="/img/cards/${tc.cardId}.jpg" alt="${esc(tc.name)}" title="${esc(tc.name)}">`).join('')}</div>` : ''}
  </div>`;
}

function playedCardsHtml(st, others, positions) {
  return (st.tableCards || []).slice(-12).map((tc) => {
    let x = tc.x;
    let y = tc.y;
    if (tc.persistent && tc.targetId) {
      const idx = others.findIndex((p) => p.id === tc.targetId);
      if (idx >= 0) {
        x = 50 + (positions[idx].x - 50) * 0.68;
        y = 50 + (positions[idx].y - 46) * 0.68;
      } else if (tc.targetId === st.youId) {
        x = 50;
        y = 82;
      }
    }
    const left = Math.max(8, Math.min(88, x));
    const top = Math.max(10, Math.min(86, y));
    return `<div class="played-card" style="left:${left}%;top:${top}%;transform:translate(-50%,-50%) rotate(${tc.rotate}deg)">
      ${hasArt(tc.cardId) ? `<img src="/img/cards/${tc.cardId}.jpg" alt="">` : `<span>${esc(tc.name)}</span>`}
    </div>`;
  }).join('');
}

function boardHtml() {
  const st = S.st;
  const me = st.me || {};
  const myTurn = st.isMyTurn && !st.pending && !st.reveal;
  const others = st.players.filter((p) => p.id !== st.youId);
  const positions = seatPositions(others.length);
  const seats = others.map((p, i) => seatChip(p, positions[i].x, positions[i].y)).join('');
  const meP = st.players.find((p) => p.id === st.youId);

  let stateText = '';
  let stateCls = 'wait';
  if (st.phase === 'ended') {
    stateText = st.noWinner ? '无人胜利' : (st.demoEnd ? '试玩结束' : '本局结束');
  } else if (st.reveal) {
    stateText = '出牌展示中…';
    stateCls = 'vote';
  } else if (st.pending) {
    stateText = st.pending.canAnswer ? '需要你表态' : '等人表态…';
    stateCls = 'vote';
  } else if (myTurn) {
    stateText = '轮到你了，出牌';
    stateCls = 'mine';
  } else {
    stateText = `等 ${esc(st.turnName || '')} 行动`;
  }

  const shengCards = (me.hand ? me.hand.sheng : []).map((c) => cardHtml(c)).join('');
  const hairenCards = (me.hand ? me.hand.hairen : []).map((c) => cardHtml(c)).join('');
  const lastEvent = st.log && st.log.length ? st.log[st.log.length - 1].text : '';

  const logs = (st.log || []).slice(-30).map((l) => {
    let cls = 'lg';
    if (/💀/.test(l.text)) cls += ' dead';
    else if (/🏆|❓|🗳️|🃏|🎬/.test(l.text)) cls += ' hl';
    return `<div class="${cls}">${esc(l.text)}</div>`;
  }).join('');

  return `
  <div class="table">
    <div class="topbar">
      <div>
        <div class="brand">煮酒论出生</div>
        <div class="round">第 <b>${st.round}</b> 轮 · 房间 ${esc(st.code)}</div>
      </div>
      <div class="deck-counts">
        <span class="deck-pill">出生 <i>${st.decks.sheng}</i></span>
        <span class="deck-pill">害人 <i>${st.decks.hairen}</i></span>
        <span class="deck-pill">好似 <i>${st.decks.haoxi}</i></span>
      </div>
    </div>

    <div class="board">
      <div class="felt" style="background-image:url('/img/table-texture.jpg')">
        <div class="decks">
          <div class="deck"><div class="pile-back sm" style="background-image:url('/img/backs/back-sheng.jpg')"></div><span>出生 ${st.decks.sheng}</span></div>
          <div class="deck"><div class="pile-back sm" style="background-image:url('/img/backs/back-hairen.jpg')"></div><span>害人精 ${st.decks.hairen}</span></div>
          <div class="deck"><div class="pile-back sm" style="background-image:url('/img/backs/back-haoxi.jpg')"></div><span>好似 ${st.decks.haoxi}</span></div>
        </div>
        <div class="played">${playedCardsHtml(st, others, positions)}</div>
      </div>
      <div class="seats">${seats}</div>
      ${meP ? seatChip(meP, 50, 94) : ''}
    </div>

    ${st.reveal && st.reveal.stage === 'window' && (st.myResponses || []).length
      ? '<div class="counter-hint">反制窗口：点高亮的牌即可反制</div>' : ''}

    ${st.demo ? '<div class="demo-bar">测试版 · 【害人精】无效果 · 第 6 轮结束 · 【好似】正常结算</div>' : ''}

    <div class="turnbar">
      <span class="who">${myTurn ? '你的回合' : `当前：${esc(st.turnName || '')}`}</span>
      <span class="state ${stateCls}">${stateText}</span>
    </div>

    ${st.canOpeningPlay ? `<div class="opening-bar">
      <span>第 ${st.round} 轮开始前</span>
      <button class="btn small" data-act="opening-nawo">提前打出【你能把我怎么办呀~】</button>
    </div>` : ''}

    <div class="hand-wrap ${st.reveal ? 'over-reveal' : ''}">
      ${shengCards ? `<div class="hand-label">出生 · ${me.hand.sheng.length} 张</div><div class="hand">${shengCards}</div>` : ''}
      ${hairenCards ? `<div class="hand-label">害人精 · ${me.hand.hairen.length} 张</div><div class="hand">${hairenCards}</div>` : ''}
      ${!shengCards && !hairenCards ? '<div class="empty-hand">手里没牌了，等待抽牌…</div>' : ''}
    </div>

    <div class="logbox">${logs || '<div class="lg">牌局还没开始记录。</div>'}</div>

    <div class="actionbar">
      <button class="btn ghost" data-act="rules">规则</button>
      ${myTurn
        ? '<button class="btn danger" data-act="pass">认命，抽【好似】</button>'
        : `<button class="btn" data-act="pass" disabled>${st.reveal ? '展示中…' : (st.pending ? '等待表态…' : '还没轮到你')}</button>`}
    </div>
    ${st.isHost && st.phase !== 'ended' ? `<div class="host-tools">
      ${!st.pending && !st.reveal ? '<button class="btn ghost small" data-act="skip-turn">跳过当前玩家</button>' : ''}
      <button class="btn ghost small" data-act="end-game">结束本局</button>
    </div>` : ''}
  </div>`;
}

/* 屏幕中央的大字效果 */
function showEffect(e) {
  if (!e || !e.id) return;
  if (e.ts && Date.now() - e.ts > 4000) return;
  if (S.fxId === e.id) return;
  S.fxId = e.id;
  const el = document.getElementById('fx');
  if (!el) return;
  const isDeath = e.kind === 'death' || e.outcome === '出局';
  const cls = ['fx-card'];
  if (e.outcome === '被反制') cls.push('cancelled');
  if (isDeath) cls.push('death');
  const name = isDeath ? '出局' : `【${esc(e.name)}】`;
  const who = isDeath ? '有人倒下了' : esc(e.actorName || '');
  const text = e.outcome === '被反制' ? '被反制，没有生效' : (e.text || '');
  el.innerHTML = `<div class="${cls.join(' ')}">
    <div class="fx-who">${who}</div>
    <div class="fx-name">${name}</div>
    <div class="fx-text">${esc(text)}</div>
  </div>`;
  el.hidden = false;
  // 出局大字出现的同一刻播放出局音效
  if (isDeath || e.deaths > 0) sfx('death', 0.7);
  clearTimeout(S.fxTimer);
  S.fxTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

function cardHtml(c) {
  const sel = S.sel && S.sel.cardId === c.id;
  let cls = ['card', 'deck-' + c.deck];
  const isCounter = !!(S.st && S.st.reveal && S.st.reveal.stage === 'window'
    && (S.st.myResponses || []).some((x) => x.id === c.id));
  if (isCounter) cls = cls.filter((x) => x !== 'dim');
  if (c.playable) cls.push('playable'); else if (!isCounter) cls.push('dim');
  if (sel) cls.push('selected');
  if (isCounter) cls.push('counterable');
  const art = hasArt(c.id);
  if (art) cls.push('has-art');
  const meta = cardMeta(c.id);
  const tag = c.deck === 'sheng' ? '出生' : '害人精';
  return `<button class="${cls.join(' ')}" data-card="${c.id}">
    ${art ? `<img class="cart" src="/img/cards/${c.id}.jpg" alt="" loading="lazy">` : ''}
    <span class="card-deck-tag tag-${c.deck}">${tag}</span>
    ${isCounter ? '<span class="corner counter-corner">可反制</span>' : (meta && meta.responseOnly ? '<span class="corner">反制</span>' : '')}
    <span class="cname">${esc(c.name)}</span>
    <span class="ctext">${esc(c.text)}</span>
  </button>`;
}

/* ───────── 出牌面板 ───────── */
function sheetHtml() {
  if (!S.sel) return '';
  const c = findMyCard(S.sel.cardId);
  if (!c) return '';
  const targets = S.sel.targets || [];
  const need = c.target === 'two' ? 2 : (c.target === 'one' || c.target === 'card' ? 1 : 0);

  let targetHtml = '';
  if (need > 0) {
    const pool = c.id === 's_mo_tou' ? S.st.players.filter((p) => p.alive) : aliveOthers();
    targetHtml = `<div class="targets">${pool.map((p) => {
      const on = targets.includes(p.id);
      const full = !on && targets.length >= need;
      return `<button class="target ${on ? 'on' : ''}" data-target="${p.id}" ${full ? 'disabled' : ''}>${esc(p.name)}</button>`;
    }).join('')}</div>`;
  }

  let extra = '';
  if (c.id === 'h_ding_zhen') {
    extra = `<div class="reveal-sub" style="text-align:left">猜他手里有哪张牌：</div>
      <select class="input" data-guess>
        <option value="">请选择一张牌…</option>
        ${guessOptions()}
      </select>`;
  }
  if (c.id === 's_xiang_yao') {
    extra = `<div class="reveal-sub" style="text-align:left">给他抽哪一副？</div>
      <div class="row">
        <button class="target ${S.sel.choice !== 'hairen' ? 'on' : ''}" data-choice="sheng">【出生】</button>
        <button class="target ${S.sel.choice === 'hairen' ? 'on' : ''}" data-choice="hairen">【害人精】</button>
      </div>`;
  }

  const ready = targets.length >= need && (c.id !== 'h_ding_zhen' || !!S.sel.guess);
  return `
  <div class="sheet">
    <div class="sheet-inner">
      <button class="close" data-act="cancel-sel">×</button>
      ${hasArt(c.id) ? `<img class="sheet-art" src="/img/cards/${c.id}.jpg" alt="${esc(c.name)}">` : ''}
      <h3>${esc(c.name)}</h3>
      <div class="sub">${esc(c.text)}</div>
      ${need > 0 ? `<div style="font-size:12px;color:var(--muted)">选择目标${need === 2 ? '（两名）' : ''}</div>` : ''}
      ${targetHtml}
      ${extra}
      <div class="actions">
        <button class="btn ghost" data-act="cancel-sel">取消</button>
        <button class="btn" data-act="play" ${ready ? '' : 'disabled'}>打出</button>
      </div>
    </div>
  </div>`;
}

function guessOptions() {
  if (!S.cards) return '';
  return ['sheng', 'hairen'].map((deck) => {
    const label = deck === 'sheng' ? '出生' : '害人精';
    const opts = S.cards.filter((c) => c.deck === deck)
      .map((c) => `<option value="${c.id}">${esc(label)} · ${esc(c.name)}</option>`).join('');
    return `<optgroup label="${label}">${opts}</optgroup>`;
  }).join('');
}

/* ───────── 编故事 / 投票 / 询问 ───────── */
function setupHtml() {
  const st = S.st;
  if (!st || st.phase !== 'setup' || !st.setup) return '';
  const s = st.setup;
  if (!s.canAnswer) {
    return `<div class="overlay"><div class="modal">
      <h2>现实条件登记</h2>
      <div class="q">等待其他人…（${s.answered}/${s.total}）</div>
    </div></div>`;
  }
  const rows = s.conditions.map((c) => {
    const opts = c.self
      ? '<option value="no">否</option><option value="yes">是</option>'
      : '<option value="no">否</option>' + s.players.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    return `<div class="setup-row">
      <div class="setup-label">${esc(c.label)}</div>
      <select class="input" data-cond="${c.id}">${opts}</select>
    </div>`;
  }).join('');
  return `<div class="overlay"><div class="modal">
    <h2>开局现实条件登记</h2>
    <div class="q">为每个条件选一个人（可选“否”）。幽闭恐惧症和开门扫黄问的是你自己。</div>
    <div class="setup-list">${rows}</div>
  </div><button class="btn setup-fab" data-act="setup-submit">提交</button></div>`;
}

function pendingHtml() {
  const st = S.st;
  if (!st || !st.pending || st.phase === 'ended') return '';
  const p = st.pending;
  const answered = p.answered.length;
  const total = p.required.length;

  if (p.type === 'rps-setup') {
    const others = st.players.filter((x) => x.alive && x.id !== st.youId);
    return `<div class="overlay"><div class="modal">
      <h2>赌博默示录</h2>
      <div class="q">选对手、押注、出手势；没押中你出局。</div>
      <select class="input" id="rpsTarget">${others.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>
      <select class="input" id="rpsBet">
        <option value="win">押自己赢</option><option value="lose">押自己输</option><option value="draw">押平局</option>
      </select>
      <select class="input" id="rpsGesture">
        <option value="rock">石头</option><option value="scissors">剪刀</option><option value="paper">布</option>
      </select>
      <button class="btn block" data-act="rps-setup">下注</button>
    </div></div>`;
  }

  if (p.type === 'rps-pick') {
    return `<div class="overlay"><div class="modal">
      <h2>对方下注了</h2>
      <div class="q">选你的手势，别让他押中。</div>
      <div class="yesno">
        <button class="btn" data-act="rps-pick" data-gesture="rock">石头</button>
        <button class="btn" data-act="rps-pick" data-gesture="scissors">剪刀</button>
        <button class="btn" data-act="rps-pick" data-gesture="paper">布</button>
      </div>
    </div></div>`;
  }

  if (p.type === 'custom-write') {
    const others = st.players.filter((x) => x.alive && x.id !== st.youId);
    return `<div class="overlay"><div class="modal">
      <h2>自定义赌局</h2>
      <div class="q">60 秒内写赌什么，并选一名裁判。</div>
      <textarea class="input story-input" id="betText" maxlength="120" placeholder="例如：我赌你这把能赢"></textarea>
      <select class="input" id="referee">${others.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>
      <button class="btn block" data-act="custom-write">交给裁判</button>
    </div></div>`;
  }

  if (p.type === 'custom-judge') {
    return `<div class="overlay"><div class="modal">
      <h2>你来当裁判</h2>
      <div class="q">${esc(p.meta.text || '')}</div>
      <div class="yesno">
        <button class="btn" data-act="custom-judge" data-value="win">判他赢</button>
        <button class="btn danger" data-act="custom-judge" data-value="lose">判他输</button>
      </div>
    </div></div>`;
  }

  if (p.type === 'line-write') {
    return `<div class="overlay"><div class="modal">
      <h2>巴巴尔你个___</h2>
      <div class="q">写一句名句，并写出要消去的那一部分；60 秒内有人答出你就出局。</div>
      <input class="input" id="lineFull" maxlength="80" placeholder="完整名句">
      <input class="input" id="lineBlank" maxlength="40" placeholder="要消去的部分">
      <button class="btn block" data-act="line-write">出题</button>
    </div></div>`;
  }

  if (p.type === 'line-guess') {
    return `<div class="overlay"><div class="modal">
      <h2>接上这句名句</h2>
      <div class="q">${esc(p.meta.mask || '')}</div>
      <input class="input" id="lineAnswer" maxlength="40" placeholder="被消去的部分">
      <div class="yesno">
        <button class="btn" data-act="line-answer">提交</button>
        <button class="btn ghost" data-act="line-pass">弃权</button>
      </div>
    </div></div>`;
  }

  if (p.type === 'crash-number') {
    return `<div class="overlay"><div class="modal">
      <h2>孩子们我坠机了</h2>
      <div class="q">报一下你身上物件总数（不含身体部位与服饰）；是 2、4 或 24 就出局。</div>
      <input class="input" id="crashNum" type="number" min="0" max="99" placeholder="数量">
      <button class="btn block" data-act="crash-number">报数</button>
    </div></div>`;
  }

  if (p.type === 'review') {
    const target = st.players.find((x) => x.id === p.meta.targetId);
    const left = Math.max(0, Math.ceil(((p.deadline || Date.now()) - Date.now()) / 1000));
    return `<div class="overlay"><div class="modal">
      <h2>${esc(target ? target.name : '')} 的野史</h2>
      <div class="story-text">${esc(p.story || '')}</div>
      <div class="story-meta">认可 ${p.reviewYes} · 不认可 ${p.reviewNo} · 剩 <b id="reviewTimer">${left}</b> 秒 · 已关闭 ${p.closed.length}/${p.required.length + 1}</div>
      ${p.canVote
        ? `<div class="yesno">
             <button class="btn" data-act="review-vote" data-value="yes">认可</button>
             <button class="btn danger" data-act="review-vote" data-value="no">不认可</button>
           </div>`
        : ''}
      ${p.hasVoted && p.canClose
        ? '<button class="btn ghost block" style="margin-top:10px" data-act="review-close">关闭，继续</button>'
        : ''}
      ${!p.canVote && !p.canClose ? '<div class="wait">等待其他人阅读并关闭…</div>' : ''}
    </div></div>`;
  }

  if (p.type === 'story') {
    const elapsed = Math.max(0, Math.floor((Date.now() - (p.storyStartedAt || Date.now())) / 1000));
    const target = st.players.find((x) => x.id === p.meta.targetId);
    if (p.canAnswer) {
      return `<div class="overlay"><div class="modal">
        <h2>编个野史</h2>
        <div class="q">${esc(p.question)}<br>至少 ${p.minChars} 个字。2 分钟后其他人可以投票打断；被打断就要抽 3 张【好似】。</div>
        <textarea id="storyInput" class="input story-input" maxlength="400" placeholder="随便编，编得越离谱越好…"></textarea>
        <div class="story-meta"><span id="storyCount">0</span>/${p.minChars} 字 · 已用 <b id="storyTimer">${elapsed}</b> 秒</div>
        <button class="btn block" data-act="story-submit">交卷</button>
      </div></div>`;
    }
    return `<div class="overlay"><div class="modal">
      <h2>等 ${esc(target ? target.name : '')} 编故事</h2>
      <div class="q">${esc(p.question)}</div>
      <div class="wait">已用 <b id="storyTimer">${elapsed}</b> 秒 · 打断票 ${p.storyVotes}/${p.storyNeedVotes}</div>
      ${p.canVoteInterrupt
        ? '<button class="btn danger block" style="margin-top:14px" data-act="story-vote">投票打断</button>'
        : `<div class="wait">${elapsed >= 120 ? '等待其他人投票…' : '2 分钟后可以投票打断'}</div>`}
    </div></div>`;
  }

  if (p.type === 'ask') {
    if (!p.canAnswer) {
      return `<div class="overlay"><div class="modal">
        <h2>等待表态</h2>
        <div class="q">${esc(p.question)}</div>
        <div class="wait">已表态 ${answered}/${total}，等剩下的人</div>
      </div></div>`;
    }
    return `<div class="overlay"><div class="modal">
      <h2>需要你回答</h2>
      <div class="q">${esc(p.question)}</div>
      <div class="yesno">
        <button class="btn" data-act="answer" data-value="yes">是</button>
        <button class="btn ghost" data-act="answer" data-value="no">不是</button>
      </div>
    </div></div>`;
  }

  const voters = st.players.filter((x) => x.alive && x.id !== st.youId);
  if (!p.canAnswer) {
    return `<div class="overlay"><div class="modal">
      <h2>投票中</h2>
      <div class="q">${esc(p.question)}</div>
      <div class="wait">已投 ${answered}/${total} 票，等其他人</div>
    </div></div>`;
  }
  return `<div class="overlay"><div class="modal">
    <h2>投票</h2>
    <div class="q">${esc(p.question)}</div>
    <div class="votes">
      ${voters.map((x) => `<button class="vote-p" data-vote="${x.id}">
        <span>${esc(x.name)}</span><span style="color:var(--muted);font-size:12px">投给他</span>
      </button>`).join('')}
    </div>
    <div class="wait">已投 ${answered}/${total} 票 · 平票则无人出局</div>
  </div></div>`;
}

/* ───────── 出牌展示 / 反制窗口 ───────── */
function revealHtml() {
  const st = S.st;
  if (!st || !st.reveal) { S.respondObj = null; return ''; }
  const r = st.reveal;
  if (S.respondObj && S.respondObj.revealId !== r.id) S.respondObj = null;

  if (r.stage === 'back') {
    const back = r.deck === 'sheng' ? 'back-sheng' : (r.deck === 'hairen' ? 'back-hairen' : 'back-haoxi');
    const deckName = r.deck === 'sheng' ? '出生' : (r.deck === 'hairen' ? '害人精' : '好似');
    return `<div class="overlay reveal"><div class="reveal-box">
      <div class="reveal-label">${esc(r.actorName)} 打出一张【${deckName}】</div>
      <div class="flip-card" style="background-image:url('/img/backs/${back}.jpg')"></div>
      <div class="reveal-hint">牌背展示中…</div>
    </div></div>`;
  }

  const targetText = r.targetNames.length ? ` → ${r.targetNames.join('、')}` : '';
  const targeted = (r.targetIds || []).includes(st.youId);
  let actions = '';
  if (S.respondObj) {
    const targets = st.reveal.objectionTargets || [];
    actions = `<div class="reveal-sub">效果转移给（不能选出牌者与原目标）：</div>
      <div class="targets">${targets.map((p) => `<button class="target" data-respond-target="${p.id}">${esc(p.name)}</button>`).join('')}</div>
      <button class="btn ghost small" data-act="cancel-respond">取消</button>`;
  } else if (r.canRespond) {
    actions = `<div class="reveal-sub hot">${targeted ? '这张牌指向你，你可以反制！' : '你可以打出反制牌：'}</div>
      <div class="reveal-actions">
        ${st.myResponses.map((c) => `<button class="btn small" data-act="respond" data-card="${c.id}">${esc(c.name)}</button>`).join('')}
        <button class="btn ghost small" data-act="pass-response">不出</button>
      </div>`;
  } else if (r.canPass) {
    actions = '<button class="btn ghost small" data-act="pass-response">不出反制</button>';
  }

  const left = Math.max(0, ((r.endsAt || Date.now()) - Date.now()) / 1000).toFixed(1);
  return `<div class="overlay reveal"><div class="reveal-box ${targeted ? 'targeted' : ''}">
    <div class="reveal-label">${esc(r.actorName)} 打出${esc(targetText)}${targeted ? '（指向你！）' : ''}</div>
    ${hasArt(r.cardId) ? `<img class="reveal-card" src="/img/cards/${r.cardId}.jpg" alt="">`
      : `<div class="reveal-card textcard"><b>${esc(r.cardName)}</b></div>`}
    <div class="reveal-name">【${esc(r.cardName)}】</div>
    ${actions}
    <div class="reveal-hint">${r.isActor ? '等待其他人反制…' : `反制窗口 <b id="revealTimer">${left}</b> 秒`}</div>
  </div></div>`;
}

/* ───────── 结算 ───────── */
function endedHtml() {
  const st = S.st;
  if (!st || st.phase !== 'ended' || S.dismissEnded) return '';

  if (st.demoEnd) {
    return `<div class="overlay"><div class="modal ended">
      <div class="crown">🎬</div>
      <h2>试玩结束</h2>
      <div class="names">感谢试玩</div>
      <div class="q" style="text-align:left;max-height:32dvh;overflow:auto">
        ${(st.log || []).slice(-10).map((l) => `<div>${esc(l.text)}</div>`).join('')}
      </div>
      <div class="actions">
        <button class="btn ghost" data-act="dismiss-ended">看看牌桌</button>
        <button class="btn" data-act="home">再开一桌</button>
      </div>
    </div></div>`;
  }

  const names = (st.winnerIds || []).map((id) => {
    const p = st.players.find((x) => x.id === id);
    return p ? p.name : id;
  }).join('、');
  return `<div class="overlay"><div class="modal ended">
    <div class="crown">${st.noWinner ? '🕳️' : '🏆'}</div>
    <h2>${st.noWinner ? '无人胜利' : '本局结束'}</h2>
    ${st.noWinner
      ? '<div class="names">所有人都被这桌人玩死了</div>'
      : `<div class="names">${esc(names)}</div>`}
    <div class="q" style="text-align:left;max-height:30dvh;overflow:auto">
      ${(st.log || []).slice(-8).map((l) => `<div>${esc(l.text)}</div>`).join('')}
    </div>
    <div class="actions">
      <button class="btn ghost" data-act="dismiss-ended">看看牌桌</button>
      <button class="btn" data-act="home">再开一桌</button>
    </div>
  </div></div>`;
}

/* ───────── 野史计时 ───────── */
let storyTimerId = null;
function syncStoryTimer() {
  const el = document.getElementById('storyTimer');
  if (!S.st || !S.st.pending || S.st.pending.type !== 'story' || !el) {
    if (storyTimerId) { clearInterval(storyTimerId); storyTimerId = null; }
    return;
  }
  if (storyTimerId) return;
  storyTimerId = setInterval(() => {
    const node = document.getElementById('storyTimer');
    if (!node || !S.st || !S.st.pending || S.st.pending.type !== 'story') {
      clearInterval(storyTimerId); storyTimerId = null;
      return;
    }
    const left = Math.max(0, Math.floor((Date.now() - (S.st.pending.storyStartedAt || Date.now())) / 1000));
    node.textContent = left;
    if (left >= 120 && !S.st.pending.canAnswer && !S.st.pending.canVoteInterrupt
        && S.storyVoteShownFor !== S.st.pending.id) {
      S.storyVoteShownFor = S.st.pending.id;
      S.lastSig = '';
      refresh();
    }
  }, 500);
}

let revealTimerId = null;
function syncRevealTimer() {
  const el = document.getElementById('revealTimer');
  if (!S.st || !S.st.reveal || S.st.reveal.stage !== 'window' || !el) {
    if (revealTimerId) { clearInterval(revealTimerId); revealTimerId = null; }
    return;
  }
  if (revealTimerId) return;
  revealTimerId = setInterval(() => {
    const node = document.getElementById('revealTimer');
    if (!node || !S.st || !S.st.reveal || S.st.reveal.stage !== 'window') {
      clearInterval(revealTimerId); revealTimerId = null;
      return;
    }
    node.textContent = Math.max(0, ((S.st.reveal.endsAt || Date.now()) - Date.now()) / 1000).toFixed(1);
  }, 100);
}

let reviewTimerId = null;
function syncReviewTimer() {
  const el = document.getElementById('reviewTimer');
  if (!S.st || !S.st.pending || S.st.pending.type !== 'review' || !el) {
    if (reviewTimerId) { clearInterval(reviewTimerId); reviewTimerId = null; }
    return;
  }
  if (reviewTimerId) return;
  reviewTimerId = setInterval(() => {
    const node = document.getElementById('reviewTimer');
    if (!node || !S.st || !S.st.pending || S.st.pending.type !== 'review') {
      clearInterval(reviewTimerId); reviewTimerId = null;
      return;
    }
    node.textContent = Math.max(0, Math.ceil(((S.st.pending.deadline || Date.now()) - Date.now()) / 1000));
  }, 250);
}

/* ───────── 交互 ───────── */
async function doAction(action) {
  if (S.busy) return;
  S.busy = true;
  try {
    try {
      await api('action', { token: S.token, action });
    } catch (err) {
      // 只对网络类错误重试一次，服务器拒绝不重试
      if (!/网络/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 500));
      await api('action', { token: S.token, action });
    }
    await refresh();
  } catch (err) {
    toast(err.message);
    try { await refresh(); } catch (_) { /* ignore */ }
  } finally {
    S.busy = false;
  }
}

async function onClick(e) {
  const el = e.target.closest('[data-act],[data-card],[data-target],[data-vote],[data-choice],[data-respond-target],[data-player]');
  if (!el) return;

  sfx('click', 0.35);
  startBgm();

  if (el.dataset.player) {
    const p = S.st.players.find((x) => x.id === el.dataset.player);
    if (p) alert(`${p.name}\n满足：${(p.conditions || []).join('、') || '无'}`);
    return;
  }

  if (el.dataset.card) {
    const c = findMyCard(el.dataset.card);
    if (!c) return;
    // 反制窗口内，直接点手牌里的反制牌即可打出
    if (S.st.reveal && S.st.reveal.stage === 'window'
        && (S.st.myResponses || []).some((x) => x.id === c.id)) {
      if (c.id === 's_objection') {
        S.respondObj = { revealId: S.st.reveal.id };
        render();
        return;
      }
      doAction({ type: 'respond', cardId: c.id });
      return;
    }
    if (S.st.reveal) {
      toast('现在只能打反制牌');
      return;
    }
    if (!c.playable) {
      toast(S.st.isMyTurn ? '这张牌现在打不了' : '还没轮到你');
      return;
    }
    if (S.sel && S.sel.cardId === c.id) { S.sel = null; render(); return; }
    S.sel = { cardId: c.id, targets: [], guess: '', choice: 'sheng' };
    render();
    return;
  }

  if (el.dataset.target) {
    if (!S.sel) return;
    const id = el.dataset.target;
    const c = findMyCard(S.sel.cardId);
    if (!c) return;
    const need = c.target === 'two' ? 2 : 1;
    if (S.sel.targets.includes(id)) S.sel.targets = S.sel.targets.filter((x) => x !== id);
    else if (S.sel.targets.length < need) S.sel.targets.push(id);
    render();
    return;
  }

  if (el.dataset.choice) {
    if (!S.sel) return;
    S.sel.choice = el.dataset.choice;
    render();
    return;
  }

  if (el.dataset.vote) {
    doAction({ type: 'vote', pendingId: S.st.pending.id, targetId: el.dataset.vote });
    return;
  }

  if (el.dataset.respondTarget) {
    doAction({ type: 'respond', cardId: 's_objection', targetId: el.dataset.respondTarget });
    return;
  }

  switch (el.dataset.act) {
    case 'create': {
      const name = (document.getElementById('nameInput') || {}).value || '';
      S.name = name.trim();
      localStorage.setItem('zj_name', S.name);
      try {
        const r = await api('create', { name: S.name });
        setSession(r.token, r.code);
        await refresh();
      } catch (err) { toast(err.message); }
      return;
    }
    case 'join': {
      const name = (document.getElementById('nameInput') || {}).value || S.name || '';
      S.name = name.trim();
      if (!S.name) return toast('先填个名字');
      localStorage.setItem('zj_name', S.name);
      const code = (document.getElementById('codeInput') || {}).value || S.code;
      try {
        const r = await api('join', { code: code.trim().toUpperCase(), name: S.name });
        setSession(r.token, r.code);
        await refresh();
      } catch (err) { toast(err.message); }
      return;
    }
    case 'add-bots': {
      try {
        await api('add-bot', { token: S.token, count: 3 });
        await refresh();
      } catch (err) { toast(err.message); }
      return;
    }
    case 'test-death':
      sfx('death', 0.7);
      toast('如果听到了，说明出局音效已就绪');
      return;
    case 'start': {
      try {
        await api('start', { token: S.token });
        await refresh();
      } catch (err) { toast(err.message); }
      return;
    }
    case 'copy-link': {
      const link = location.origin + '/?room=' + S.st.code;
      try {
        await navigator.clipboard.writeText(link);
        toast('邀请链接已复制', true);
      } catch (_) { prompt('复制这个链接发给朋友：', link); }
      return;
    }
    case 'play': {
      if (!S.sel) return;
      const c = findMyCard(S.sel.cardId);
      if (!c) return;
      const action = { type: 'play', cardId: c.id };
      if (S.sel.targets[0]) action.targetId = S.sel.targets[0];
      if (S.sel.targets[1]) action.target2Id = S.sel.targets[1];
      if (c.id === 'h_ding_zhen') action.guess = S.sel.guess;
      if (c.id === 's_xiang_yao') action.choice = S.sel.choice;
      S.sel = null;
      doAction(action);
      return;
    }
    case 'cancel-sel':
      S.sel = null;
      render();
      return;
    case 'pass': {
      if (!S.st.isMyTurn || S.st.pending || S.st.reveal) return;
      if (!confirm('确定不出牌、直接抽一张【好似】吗？')) return;
      doAction({ type: 'pass' });
      return;
    }
    case 'answer':
      doAction({ type: 'answer', pendingId: S.st.pending.id, value: el.dataset.value });
      return;
    case 'rps-setup': {
      const val = (id) => { const n = document.getElementById(id); return n ? n.value : ''; };
      doAction({ type: 'rps-setup', targetId: val('rpsTarget'), bet: val('rpsBet'), gesture: val('rpsGesture') });
      return;
    }
    case 'rps-pick':
      doAction({ type: 'rps-pick', gesture: el.dataset.gesture });
      return;
    case 'custom-write': {
      const val = (id) => { const n = document.getElementById(id); return n ? n.value : ''; };
      doAction({ type: 'custom-write', text: val('betText'), refereeId: val('referee') });
      return;
    }
    case 'custom-judge':
      doAction({ type: 'custom-judge', value: el.dataset.value });
      return;
    case 'line-write': {
      const val = (id) => { const n = document.getElementById(id); return n ? n.value : ''; };
      doAction({ type: 'line-write', full: val('lineFull'), blank: val('lineBlank') });
      return;
    }
    case 'line-answer': {
      const n = document.getElementById('lineAnswer');
      doAction({ type: 'line-guess', text: n ? n.value : '' });
      return;
    }
    case 'line-pass':
      doAction({ type: 'line-guess', pass: true });
      return;
    case 'crash-number': {
      const n = document.getElementById('crashNum');
      doAction({ type: 'crash-number', value: n ? n.value : '' });
      return;
    }
    case 'setup-submit': {
      const answers = {};
      document.querySelectorAll('[data-cond]').forEach((el) => { answers[el.dataset.cond] = el.value; });
      doAction({ type: 'setup', answers });
      return;
    }
    case 'review-vote':
      doAction({ type: 'review-vote', pendingId: S.st.pending.id, value: el.dataset.value });
      return;
    case 'review-close':
      doAction({ type: 'review-close', pendingId: S.st.pending.id });
      return;
    case 'story-submit': {
      const input = document.getElementById('storyInput');
      const text = (input && input.value || '').trim();
      const min = (S.st.pending && S.st.pending.minChars) || 30;
      if (text.length < min) return toast(`至少 ${min} 个字`);
      doAction({ type: 'story', pendingId: S.st.pending.id, text });
      return;
    }
    case 'story-vote':
      doAction({ type: 'vote-interrupt', pendingId: S.st.pending.id });
      return;
    case 'opening-nawo':
      doAction({ type: 'play', cardId: 's_na_wo' });
      return;
    case 'respond': {
      if (el.dataset.card === 's_objection') {
        S.respondObj = { revealId: S.st.reveal.id };
        render();
        return;
      }
      doAction({ type: 'respond', cardId: el.dataset.card });
      return;
    }
    case 'pass-response':
      doAction({ type: 'pass-response' });
      return;
    case 'cancel-respond':
      S.respondObj = null;
      render();
      return;
    case 'rules':
      alert(
        '【流程】\n' +
        '每轮开始，所有人按随机顺位各抽 1 张【出生】；第 5 轮起额外抽 1 张【好似】。\n' +
        '轮到你：打一张【出生】或条件满足的【害人精】，否则抽一张【好似】。\n' +
        '打出牌后：先亮牌背 1 秒 → 翻面 → 反制窗口 → 结算。\n' +
        '攒到 6 张【出生】出局。最后活着的人赢。\n\n' +
        '【反制】窗口内其他人可打【你个小丑】（作废）、【你好骚啊】（反弹）、【objection】（转移目标）。\n' +
        '反制牌只看条件，不占自己的回合；但只能在窗口内打出。\n' +
        '主观判定由全场投票。'
      );
      return;
    case 'dismiss-ended':
      S.dismissEnded = true;
      render();
      return;
    case 'skip-turn': {
      if (!confirm('强制跳过当前玩家的回合？')) return;
      try { await api('skip', { token: S.token }); await refresh(); } catch (err) { toast(err.message); }
      return;
    }
    case 'end-game': {
      if (!confirm('结束本局？所有人会看到结算。')) return;
      try { await api('end', { token: S.token }); await refresh(); } catch (err) { toast(err.message); }
      return;
    }
    case 'leave': {
      if (!confirm('退出房间，回到首页？')) return;
      try { await api('leave', { token: S.token }); } catch (_) { /* 房间可能已经没了 */ }
      clearSession();
      S.st = null;
      location.href = '/';
      return;
    }
    case 'home':
      clearSession();
      S.st = null;
      location.href = '/';
      return;
    default:
      return;
  }
}

/* 下拉框 / 输入框 */
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-guess]') && S.sel) {
    S.sel.guess = e.target.value;
    const btn = document.querySelector('[data-act="play"]');
    if (btn) btn.disabled = !S.sel.guess || S.sel.targets.length < 1;
    return;
  }
  if (e.target.id === 'responseMs') {
    api('settings', { token: S.token, responseMs: Number(e.target.value) })
      .then(() => refresh())
      .catch((err) => toast(err.message));
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'storyInput') {
    const n = document.getElementById('storyCount');
    if (n) n.textContent = e.target.value.trim().length;
  }
});

boot();
