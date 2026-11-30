'use strict';
// 零依赖联机服务器：静态页面 + JSON 接口 + 轮询同步。
// 启动：node server.js   （默认 3210 端口）

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const engine = require('./game/engine.js');
const bot = require('./game/bot.js');

const PORT = Number(process.env.PORT || 3210);
// 测试版：害人精无效果、第 6 轮结束（好似仍然真实结算）。设 DEMO=0 关闭测试规则
const DEMO = process.env.DEMO !== '0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const AUDIO_DIR = path.join(__dirname, 'audio');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉了容易看错的 I O 0 1

const rooms = new Map(); // code -> room
const sessions = new Map(); // token -> { code, playerId }
const lastSeen = new Map(); // playerId -> timestamp
const streams = new Map(); // code -> Set<{ res, playerId }>

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ico': 'image/x-icon'
};

function newCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('房间号用完了，稍后再试');
}

function newToken() {
  return crypto.randomBytes(16).toString('hex');
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('请求太大了')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('请求格式不正确')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = decodeURIComponent(rel.split('?')[0]);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=60'
    });
    res.end(data);
  });
}

function serveAudio(res, urlPath) {
  const rel = decodeURIComponent(urlPath.replace(/^\/audio\//, '').split('?')[0]);
  const file = path.normalize(path.join(AUDIO_DIR, rel));
  if (!file.startsWith(AUDIO_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=60'
    });
    res.end(data);
  });
}

function sessionOf(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  const room = rooms.get(s.code);
  if (!room) return null;
  return { room, playerId: s.playerId, code: s.code };
}

function touch(room, playerId) {
  lastSeen.set(playerId, Date.now());
  const p = engine.playerById(room, playerId);
  if (p) p.connected = true;
}

function refreshConnections(room) {
  const now = Date.now();
  for (const p of room.players) {
    const seen = lastSeen.get(p.id) || 0;
    if (now - seen > 15000) p.connected = false;
  }
}

function lanUrls() {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${PORT}`);
    }
  }
  return urls;
}

function broadcast(room) {
  const set = streams.get(room.code);
  if (!set || !set.size) return;
  for (const sub of set) {
    try {
      const st = engine.state(room, sub.playerId);
      st.youId = sub.playerId;
      st.isHost = room.hostId === sub.playerId;
      if (st.isHost) st.lanUrls = lanUrls();
      sub.res.write(`data: ${JSON.stringify(st)}\n\n`);
    } catch (_) { /* ignore broken stream */ }
  }
}

// 人机自动行动：每次只走一步，留出一点间隔方便观战
function scheduleBots(room) {
  if (room.botTimer || room.phase === 'ended') return;
  let needs = false;
  if (room.pending) {
    needs = room.pending.required.some((id) => {
      const p = engine.playerById(room, id);
      return p && p.isBot && !Object.prototype.hasOwnProperty.call(room.pending.answers, id);
    });
  } else {
    const cur = engine.current(room);
    needs = room.phase === 'act' && !!(cur && cur.isBot && cur.alive);
  }
  if (!needs) return;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    try {
      const acted = bot.step(room);
      if (acted) broadcast(room);
      scheduleReveal(room);
    } catch (err) {
      console.error('[bot]', err.message);
    }
    scheduleBots(room);
  }, 1500);
}

// 牌背展示 1 秒 → 翻面 → 反制窗口 → 结算
function scheduleReveal(room) {
  const rev = room.reveal;
  if (!rev) return;
  if (rev.stage === 'back') {
    clearTimeout(room.flipTimer);
    const wait = Math.max(0, 1000 - (Date.now() - rev.createdAt));
    room.flipTimer = setTimeout(() => {
      if (room.reveal !== rev) return;
      engine.revealFace(room);
      broadcast(room);
      botResponses(room);
      scheduleWindowEnd(room, rev);
      scheduleBots(room);
    }, wait);
    return;
  }
  if (rev.stage === 'window') scheduleWindowEnd(room, rev);
}

function scheduleWindowEnd(room, rev) {
  clearTimeout(room.windowTimer);
  const wait = Math.max(0, (rev.endsAt || Date.now()) - Date.now());
  room.windowTimer = setTimeout(() => {
    if (room.reveal !== rev) return;
    engine.resolveReveal(room, false);
    broadcast(room);
    scheduleBots(room);
  }, wait + 60);
}

function botResponses(room) {
  const rev = room.reveal;
  if (!rev || rev.stage !== 'window') return;
  for (const b of engine.alivePlayers(room)) {
    if (!b.isBot || b.id === rev.actorId) continue;
    if (room.reveal !== rev) break;
    if (rev.passed.includes(b.id)) continue;
    let action = null;
    if (Math.random() < 0.35) {
      try { action = bot.chooseResponse(room, b); } catch (_) { action = null; }
    }
    if (action) {
      try {
        engine.act(room, b.id, action);
        broadcast(room);
      } catch (_) {
        engine.passResponse(room, b);
      }
    } else {
      engine.passResponse(room, b);
    }
  }
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','create']
  const name = parts[1] || '';

  if (req.method === 'POST' && name === 'create') {
    const body = await readBody(req);
    const room = engine.createRoom(newCode(), crypto.randomInt(1, 2 ** 31), { demo: DEMO });
    const p = engine.join(room, body.name);
    const token = newToken();
    rooms.set(room.code, room);
    sessions.set(token, { code: room.code, playerId: p.id });
    touch(room, p.id);
    return send(res, 200, { code: room.code, token, playerId: p.id });
  }

  if (req.method === 'POST' && name === 'join') {
    const body = await readBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: '没有这个房间，检查一下房间号' });
    const p = engine.join(room, body.name);
    const token = newToken();
    sessions.set(token, { code, playerId: p.id });
    touch(room, p.id);
    broadcast(room);
    return send(res, 200, { code, token, playerId: p.id });
  }

  if (req.method === 'GET' && name === 'state') {
    const s = sessionOf(url.searchParams.get('token'));
    if (!s) return send(res, 401, { error: '会话失效了，请重新加入房间' });
    touch(s.room, s.playerId);
    refreshConnections(s.room);
    engine.tick(s.room);
    scheduleReveal(s.room);
    const st = engine.state(s.room, s.playerId);
    st.youId = s.playerId;
    st.isHost = s.room.hostId === s.playerId;
    if (st.isHost) st.lanUrls = lanUrls();
    scheduleBots(s.room);
    return send(res, 200, st);
  }

  if (req.method === 'POST' && name === 'add-bot') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了，请重新加入房间' });
    if (s.room.hostId !== s.playerId) return send(res, 403, { error: '只有房主能加人机' });
    if (s.room.phase !== 'lobby') return send(res, 400, { error: '游戏已经开始，不能加人机了' });
    const want = Math.max(1, Math.min(Number(body.count) || 1, 8 - s.room.players.length));
    for (let i = 0; i < want; i++) engine.addBot(s.room);
    broadcast(s.room);
    return send(res, 200, { ok: true, bots: s.room.players.filter((p) => p.isBot).length });
  }

  if (req.method === 'POST' && name === 'settings') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了，请重新加入房间' });
    if (s.room.hostId !== s.playerId) return send(res, 403, { error: '只有房主能改设置' });
    if (s.room.phase !== 'lobby') return send(res, 400, { error: '游戏已经开始，不能再改' });
    const raw = Number(body.responseMs);
    if (!Number.isFinite(raw)) return send(res, 400, { error: '无效的窗口时长' });
    const ms = Math.max(500, Math.min(5000, Math.round(raw / 500) * 500));
    s.room.settings.responseMs = ms;
    return send(res, 200, { ok: true, responseMs: ms });
  }

  if (req.method === 'POST' && name === 'leave') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 200, { ok: true });
    if (s.room.phase !== 'lobby') return send(res, 400, { error: '游戏已经开始，不能退出房间' });
    engine.leave(s.room, s.playerId);
    sessions.delete(body.token);
    const humans = s.room.players.filter((p) => !p.isBot);
    if (humans.length === 0) {
      rooms.delete(s.code);
      for (const [tk, sess] of sessions) {
        if (sess.code === s.code) sessions.delete(tk);
      }
    } else {
      broadcast(s.room);
    }
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && name === 'skip') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了' });
    if (s.room.hostId !== s.playerId) return send(res, 403, { error: '只有房主能跳过回合' });
    engine.forcePass(s.room);
    broadcast(s.room);
    scheduleBots(s.room);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && name === 'end') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了' });
    if (s.room.hostId !== s.playerId) return send(res, 403, { error: '只有房主能结束本局' });
    engine.endGame(s.room);
    broadcast(s.room);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && name === 'start') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了，请重新加入房间' });
    if (s.room.hostId !== s.playerId) return send(res, 403, { error: '只有房主能开始游戏' });
    engine.start(s.room);
    broadcast(s.room);
    scheduleBots(s.room);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && name === 'action') {
    const body = await readBody(req);
    const s = sessionOf(body.token);
    if (!s) return send(res, 401, { error: '会话失效了，请重新加入房间' });
    touch(s.room, s.playerId);
    engine.tick(s.room);
    engine.act(s.room, s.playerId, body.action || {});
    broadcast(s.room);
    scheduleReveal(s.room);
    scheduleBots(s.room);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'GET' && name === 'events') {
    const s = sessionOf(url.searchParams.get('token'));
    if (!s) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('unauthorized');
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');
    const sub = { res, playerId: s.playerId };
    if (!streams.has(s.code)) streams.set(s.code, new Set());
    streams.get(s.code).add(sub);
    try {
      const st = engine.state(s.room, s.playerId);
      st.youId = s.playerId;
      st.isHost = s.room.hostId === s.playerId;
      res.write(`data: ${JSON.stringify(st)}\n\n`);
    } catch (_) { /* ignore */ }
    const ka = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) { /* ignore */ }
    }, 20000);
    req.on('close', () => {
      clearInterval(ka);
      const set = streams.get(s.code);
      if (set) set.delete(sub);
      if (set && set.size === 0) streams.delete(s.code);
    });
    return;
  }

  if (req.method === 'GET' && name === 'audio') {
    const dir = path.join(__dirname, 'audio');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => /\.(mp3|ogg|wav)$/i.test(f));
    } catch (_) { /* 没有 audio 文件夹也没关系 */ }
    return send(res, 200, { files });
  }

  if (req.method === 'GET' && name === 'cards') {
    const { CARDS, publicCard } = require('./game/cards.js');
    const cards = CARDS.map((c) => ({
      ...publicCard(c.id),
      count: c.count,
      art: fs.existsSync(path.join(PUBLIC_DIR, 'img', 'cards', c.id + '.jpg'))
    }));
    return send(res, 200, { cards });
  }

  if (req.method === 'GET' && name === 'health') {
    return send(res, 200, { ok: true, rooms: rooms.size, uptime: process.uptime() });
  }

  return send(res, 404, { error: '没有这个接口' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/audio/')) return serveAudio(res, url.pathname);
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (err instanceof engine.GameError) return send(res, 400, { error: err.message });
    console.error('[server]', err);
    return send(res, 500, { error: '服务器出错了：' + err.message });
  }
});

// 每秒检查一次回合超时；只有状态真的变了才广播
setInterval(() => {
  for (const room of rooms.values()) {
    const before = room.seq;
    engine.tick(room);
    if (room.seq !== before) {
      broadcast(room);
      scheduleReveal(room);
      scheduleBots(room);
    }
  }
}, 1000).unref();

// 定期清理：大厅放置超过 2 小时、对局结束后超过 6 小时的房间
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const age = now - room.createdAt;
    if (room.phase === 'lobby' && age > 2 * 3600e3) rooms.delete(code);
    if (room.phase === 'ended' && age > 6 * 3600e3) rooms.delete(code);
  }
  for (const [token, s] of sessions) {
    if (!rooms.has(s.code)) sessions.delete(token);
  }
}, 10 * 60e3).unref();

server.listen(PORT, '0.0.0.0', () => {
  const os = require('os');
  const nets = os.networkInterfaces();
  const lan = [];
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) lan.push(n.address);
    }
  }
  console.log('');
  console.log('  煮酒论出生 · 服务器已启动');
  console.log('  本机：  http://127.0.0.1:' + PORT);
  for (const ip of lan) console.log('  局域网：http://' + ip + ':' + PORT);
  console.log('');
  console.log('  同一 WiFi 下，朋友用"局域网"地址就能加入。');
  console.log('  按 Ctrl+C 停止。');
});
