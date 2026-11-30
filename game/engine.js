'use strict';
// 规则引擎：纯内存、纯同步逻辑。没有网络、没有界面，方便单独测试。
// 一次"需要人回答"的判定（投票 / 提问）会挂起房间，等所有人答完再继续。

const { getCard, buildDeck, publicCard, deckCards } = require('./cards');

const MAX_PLAYERS = 8;
const SHENG_LIMIT = 6;
const SHENG_DECK_SURVIVOR = 's_hao_ren';

// 涉及现实因素的【好似】条件：开局由所有真人登记“谁满足”
const RW_CONDITIONS = [
  { id: 'cash', label: '谁所持现金最少？（被做局了）' },
  { id: 'strong', label: '谁最健壮 / 留胡子最多？（成都必吃榜）' },
  { id: 'weak', label: '谁体力最虚？（11111 5！）' },
  { id: 'quiet', label: '谁最安静？（我有玉玉症）' },
  { id: 'young', label: '谁年龄最小？（手下留情喵）' },
  { id: 'closed', label: '你自己是否位于封闭环境？（幽闭恐惧症）', self: true },
  { id: 'yellow', label: '你是否符合“开门扫黄”条件？（黄段子/黄游/黄色穿搭/名字带黄）', self: true }
];

class GameError extends Error {}

// ───────────────────────── 随机数（可复现） ─────────────────────────
function makeRng(seed) {
  let a = seed >>> 0 || 1;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ───────────────────────── 房间 / 玩家 ─────────────────────────
function createRoom(code, seed, opts) {
  return {
    code,
    hostId: null,
    nextId: 0,
    demo: !!(opts && opts.demo),
    demoEnd: false,
    settings: { responseMs: 3000 },
    setup: null,
    realConditions: {},
    closedSet: [],
    yellowSet: [],
    haoxiSeq: 0,
    haoxiFeed: [],
    turnMs: 60000,
    turnDeadline: 0,
    reveal: null,
    tableCards: [],
    lastEffect: null,
    phase: 'lobby', // lobby | act | resolve | ended
    players: [],
    decks: { sheng: [], hairen: [], haoxi: [] },
    round: 1,
    turn: 0,
    order: [],      // 本局顺位：玩家 id 数组
    turnPos: 0,     // 当前玩家在 order 里的位置
    everEliminated: false,
    winnerIds: null,
    noWinner: false,
    opening: false,
    pending: null,
    cont: null,
    defaultCont: null,
    roundEndQueue: null,
    buff: false,
    taunt: null,
    pressure: {}, // { targetId: { by, count } }
    log: [],
    seq: 0,
    rng: makeRng(seed || Date.now()),
    createdAt: Date.now(),
    startedAt: null,
    turnCtx: null
  };
}

function playerById(room, id) {
  return room.players.find((p) => p.id === id) || null;
}

function alivePlayers(room) {
  return room.players.filter((p) => p.alive);
}

function aliveCount(room) {
  return alivePlayers(room).length;
}

function current(room) {
  return room.players[room.turn];
}

function log(room, text, forId) {
  room.seq += 1;
  room.log.push({ seq: room.seq, text, forId: forId || null });
  if (room.log.length > 300) room.log.splice(0, room.log.length - 300);
}

function join(room, name, opts) {
  if (room.phase !== 'lobby') throw new GameError('游戏已经开始，无法加入');
  if (room.players.length >= MAX_PLAYERS) throw new GameError('房间满了（最多 8 人）');
  const clean = String(name || '').trim().slice(0, 12);
  if (!clean) throw new GameError('请输入名字');
  if (room.players.some((p) => p.name === clean)) throw new GameError('这个名字已经有人用了');
  const seat = room.players.length;
  const playerId = 'p' + (room.nextId || 0);
  room.nextId = (room.nextId || 0) + 1;
  const p = {
    id: playerId,
    name: clean,
    seat,
    isBot: !!(opts && opts.bot),
    alive: true,
    hand: { sheng: [], hairen: [] },
    stats: {
      shengPlayed: 0, hairenPlayed: 0, shengReceived: 0, hairenReceived: 0,
      haoxiDrawn: 0, kills: 0, missedSheng: 0
    },
    flags: { skipTurns: 0, immuneRound: 0, immuneUntilRound: 0, noHairenFrom: [], noDrawThisTurn: false, buffMult: 1, bindUntilRound: 0 },
    ready: false
  };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  log(room, `${p.name} 加入了房间`);
  return p;
}

function addBot(room) {
  const n = room.players.filter((p) => p.isBot).length + 1;
  return join(room, `人机${n}`, { bot: true });
}

function leave(room, playerId) {
  if (room.phase !== 'lobby') throw new GameError('游戏已经开始，不能退出房间');
  const idx = room.players.findIndex((p) => p.id === playerId);
  if (idx < 0) return room.players.length;
  const [p] = room.players.splice(idx, 1);
  room.players.forEach((pl, i) => { pl.seat = i; });
  if (room.hostId === playerId) {
    const human = room.players.find((x) => !x.isBot);
    room.hostId = human ? human.id : null;
  }
  log(room, `${p.name} 离开了房间`);
  return room.players.length;
}

function start(room) {
  if (room.phase !== 'lobby') throw new GameError('已经开始了');
  if (room.players.length < 2) throw new GameError('至少需要 2 个人');
  // 牌库按人数缩放：4 人局是基准，人越多每张牌印得越多，避免牌库过早抽空
  const factor = room.players.length / 4;
  room.decks.sheng = shuffle(buildDeck('sheng', factor), room.rng);
  room.decks.hairen = shuffle(buildDeck('hairen', factor), room.rng);
  room.decks.haoxi = shuffle(buildDeck('haoxi', factor), room.rng);
  room.startedAt = Date.now();
  log(room, `游戏开始：${room.players.length} 人局，每人 3 张【出生】+ 1 张【害人精】`);
  for (const p of room.players) {
    drawSheng(room, p, 3, '开局');
    drawHairen(room, p, 1, '开局');
  }
  // 开局随机顺位
  room.order = shuffle(room.players.map((p) => p.id), room.rng);
  room.turnPos = 0;
  room.turn = playerById(room, room.order[0]).seat;
  room.phase = 'act';
  log(room, `本局顺位：${room.order.map((id) => playerById(room, id).name).join(' → ')}`);
  // 先做现实条件登记，再开始第一轮
  startSetup(room, () => {
    runRoundStart(room, 1, () => {
      if (room.phase === 'ended') return;
      room.opening = true;
      startTurn(room);
    });
  });
}

// ───────────────────────── 开局现实条件登记 ─────────────────────────
function startSetup(room, done) {
  room.phase = 'setup';
  room.setup = { answers: {}, deadline: Date.now() + 120000, done };
  for (const p of room.players) if (p.isBot) room.setup.answers[p.id] = {};
  log(room, '📋 开局现实条件登记：所有人选择谁满足这些条件');
  const humans = room.players.filter((p) => !p.isBot && p.alive);
  if (humans.length === 0) resolveSetup(room);
}

function submitSetup(room, p, action) {
  if (!room.setup) throw new GameError('现在不在登记阶段');
  if (p.isBot || !p.alive) throw new GameError('你不需要登记');
  if (room.setup.answers[p.id]) throw new GameError('你已经提交过了');
  const ans = action.answers && typeof action.answers === 'object' ? action.answers : {};
  room.setup.answers[p.id] = ans;
  const humans = room.players.filter((q) => !q.isBot && q.alive);
  if (humans.every((q) => room.setup.answers[q.id])) resolveSetup(room);
}

function resolveSetup(room) {
  if (!room.setup) return;
  const done = room.setup.done;
  const humans = room.players.filter((p) => !p.isBot && p.alive);
  const alive = alivePlayers(room);
  const pickOne = (arr) => arr[Math.floor(room.rng() * arr.length)];
  room.realConditions = {};
  room.closedSet = [];
  room.yellowSet = [];
  for (const cond of RW_CONDITIONS) {
    if (cond.self) {
      const set = humans
        .filter((h) => (room.setup.answers[h.id] || {})[cond.id] === 'yes')
        .map((h) => h.id);
      if (cond.id === 'closed') room.closedSet = set;
      else if (cond.id === 'yellow') room.yellowSet = set;
      continue;
    }
    const votes = [];
    for (const h of humans) {
      const v = (room.setup.answers[h.id] || {})[cond.id];
      const target = v && v !== 'no' ? playerById(room, v) : null;
      if (target && target.alive) votes.push(target.id);
    }
    const uniq = Array.from(new Set(votes));
    const chosen = uniq.length ? pickOne(uniq) : pickOne(alive);
    if (chosen) room.realConditions[cond.id] = chosen.id;
  }
  room.setup = null;
  room.phase = 'act';
  log(room, '📋 现实条件登记完成');
  if (done) done();
}

function startTurn(room) {
  if (room.phase === 'ended') return;
  const p = current(room);
  if (!p || !p.alive) return stepTurn(room);
  room.turnCtx = { shengPlayed: false, givers: [], turnIndex: room.turnPos || 0 };
  p.flags.noDrawThisTurn = false;
  // 先发制人：本回合内被束缚，轮到自己时直接跳过
  if (p.flags.bindUntilRound >= room.round) {
    log(room, `${p.name} 被束缚，本回合无法行动`);
    stepTurn(room);
    return;
  }
  if (p.flags.skipTurns > 0) {
    p.flags.skipTurns -= 1;
    log(room, `${p.name} 被束缚，跳过本回合`);
    stepTurn(room);
    return;
  }
  room.phase = 'act';
  room.turnDeadline = Date.now() + room.turnMs;
  log(room, `—— 轮到 ${p.name} ——`);
}

// ───────────────────────── 抽牌 ─────────────────────────
function shengDeckDead(room) {
  const d = room.decks.sheng;
  return d.length === 0 || d.every((id) => id === SHENG_DECK_SURVIVOR);
}

function drawSheng(room, p, n, reason) {
  if (room.phase === 'ended') return;
  for (let i = 0; i < n; i++) {
    if (shengDeckDead(room)) {
      if (room.decks.sheng.length === 0) return endNoWinner(room, '【出生】牌库抽空了');
      return endNoWinner(room, '【出生】牌库只剩【我想做个好人】');
    }
    const id = room.decks.sheng.pop();
    p.hand.sheng.push(id);
    log(room, `${p.name} 抽到 1 张【出生】${reason ? '（' + reason + '）' : ''}`);
    checkShengLimit(room, p);
    if (room.phase === 'ended') return;
    if (shengDeckDead(room)) {
      if (room.decks.sheng.length === 0) return endNoWinner(room, '【出生】牌库抽空了');
      return endNoWinner(room, '【出生】牌库只剩【我想做个好人】');
    }
  }
}

function drawHairen(room, p, n, reason) {
  if (room.phase === 'ended') return;
  for (let i = 0; i < n; i++) {
    if (room.decks.hairen.length === 0) {
      log(room, '【害人精】牌库抽空了');
      return;
    }
    const id = room.decks.hairen.pop();
    p.hand.hairen.push(id);
    log(room, `${p.name} 抽到 1 张【害人精】${reason ? '（' + reason + '）' : ''}`);
  }
}

function drawHaoxi(room, p, reason, opts) {
  if (!p.alive) return;
  if (room.phase === 'ended') return;
  if (room.decks.haoxi.length === 0) {
    log(room, '【好似】牌库抽空了');
    return;
  }
  if (p.flags.immuneUntilRound >= room.round) {
    log(room, `${p.name} 免疫了这次【好似】（${reason}）`);
    return;
  }
  const id = room.decks.haoxi.pop();
  p.stats.haoxiDrawn += 1;
  room.haoxiSeq = (room.haoxiSeq || 0) + 1;
  room.haoxiFeed.push({ id: 'hx' + room.haoxiSeq, cardId: id, victimId: p.id, ts: Date.now() });
  if (room.haoxiFeed.length > 12) room.haoxiFeed.shift();
  const cardName = getCard(id).name;
  if (opts && opts.hidden) {
    log(room, `${p.name} 抽到 1 张【好似】（内容仅自己可见）`);
    log(room, `你的【好似】是：${cardName}（${reason}）`, p.id);
  } else {
    log(room, `${p.name} 抽到【好似·${cardName}】（${reason}）`);
  }
  resolveHaoxi(room, p, id);
}

function checkShengLimit(room, p) {
  if (!p.alive) return;
  if (p.hand.sheng.length >= SHENG_LIMIT) {
    eliminate(room, p, `攒到 ${SHENG_LIMIT} 张【出生】，想法过于邪恶`);
  }
}

// ───────────────────────── 淘汰 / 胜负 ─────────────────────────
function eliminate(room, p, reason, byId) {
  if (!p.alive || room.phase === 'ended') return;
  p.alive = false;
  p.flags.skipTurns = 0;
  room.everEliminated = true;
  if (byId) {
    const killer = playerById(room, byId);
    if (killer && killer.alive) killer.stats.kills += 1;
  }
  log(room, `💀 ${p.name} 出局（${reason}）`);
  const deathText = `${p.name} 出局：${reason}`;
  if (Array.isArray(room.resolveDeaths)) {
    room.resolveDeaths.push(deathText);
  } else {
    room.lastEffect = {
      id: 'fx' + room.seq + '_' + Date.now(), ts: Date.now(),
      kind: 'death', actorName: '', name: '出局', text: deathText, outcome: '出局'
    };
  }
  checkWin(room);
}

function checkWin(room) {
  if (room.phase === 'ended') return;
  const alive = alivePlayers(room);
  if (alive.length > 1) return;
  room.phase = 'ended';
  room.pending = null;
  room.cont = null;
  if (alive.length === 1) {
    room.winnerIds = [alive[0].id];
    log(room, `🏆 ${alive[0].name} 是最后的赢家`);
  } else {
    room.winnerIds = [];
    room.noWinner = true;
    log(room, '场上无人存活，本局无人胜利');
  }
}

function endNoWinner(room, why) {
  if (room.phase === 'ended') return;
  room.phase = 'ended';
  room.pending = null;
  room.cont = null;
  room.winnerIds = [];
  room.noWinner = true;
  log(room, `游戏结束：${why}，无人胜利`);
}

// ───────────────────────── 行动入口 ─────────────────────────
function act(room, playerId, action) {
  const p = playerById(room, playerId);
  if (!p) throw new GameError('玩家不存在');
  if (room.phase === 'ended') throw new GameError('本局已经结束');
  tick(room);
  if (room.phase === 'ended') throw new GameError('本局已经结束');
  if (room.phase === 'reveal') {
    if (action.type === 'respond') return respond(room, p, action);
    if (action.type === 'pass-response') return passResponse(room, p);
    throw new GameError('现在只能打出反制牌或跳过');
  }
  if (room.pending) {
    if ((action.type === 'vote-interrupt' || action.type === 'interrupt') && room.pending.type === 'story') {
      return voteInterruptStory(room, p);
    }
    return submitPending(room, p, action);
  }
  if (room.phase === 'setup') return submitSetup(room, p, action);
  if (room.phase !== 'act') throw new GameError('现在不能行动');

  // 【你能把我怎么办呀~】可以在每轮第一个人行动前，由任何人提前打出
  if (room.opening && action.type === 'play' && action.cardId === 's_na_wo' && current(room).id !== p.id) {
    return playOpeningCard(room, p);
  }

  if (current(room).id !== p.id) throw new GameError('还没轮到你');
  if (!p.alive) throw new GameError('你已经出局了');

  if (action.type === 'play') return playCard(room, p, action);
  if (action.type === 'pass') return passTurn(room, p);
  throw new GameError('未知行动');
}

function passTurn(room, p) {
  room.opening = false;
  log(room, `${p.name} 没有可打的牌，认命抽一张【好似】`);
  drawHaoxi(room, p, '无牌可出');
  if (room.phase === 'ended') return;
  if (room.pending) {
    room.cont = () => finishTurn(room);
    return;
  }
  finishTurn(room);
}

function forcePass(room) {
  if (room.phase !== 'act' || room.pending || room.reveal) {
    throw new GameError('现在不能跳过回合');
  }
  const p = current(room);
  if (!p || !p.alive) return;
  room.turnDeadline = 0;
  log(room, `⏭️ 房主强制跳过了 ${p.name} 的回合`);
  passTurn(room, p);
}

function endGame(room) {
  if (room.phase === 'ended') return;
  room.phase = 'ended';
  room.winnerIds = [];
  room.noWinner = true;
  room.pending = null;
  room.cont = null;
  room.reveal = null;
  room.turnDeadline = 0;
  log(room, '🛑 房主结束了本局');
}

function playOpeningCard(room, p) {
  if (!p.alive) throw new GameError('你已经出局了');
  const idx = p.hand.sheng.indexOf('s_na_wo');
  if (idx < 0) throw new GameError('你手里没有这张牌');
  if (!room.opening) throw new GameError('只能在每轮第一个玩家行动前打出');
  p.hand.sheng.splice(idx, 1);
  p.stats.shengPlayed += 1;
  log(room, `${p.name} 在回合开始前打出一张牌…`);
  // 同样进入展示/反制窗口；但不消耗自己的回合
  room.reveal = {
    id: 'r' + (room.seq + 1),
    cardId: 's_na_wo',
    actorId: p.id,
    targetIds: [],
    kind: 'card',
    parent: null,
    rootOriginalTargets: [],
    stage: 'back',
    responseMs: room.settings.responseMs,
    mult: 1,
    action: {},
    passed: [],
    createdAt: Date.now(),
    noTurnAdvance: true
  };
  room.phase = 'reveal';
}

const AMPLIFIABLE = new Set([
  's_xing_shan', 's_tiao_zhan', 's_da_tang', 's_xiang_yao', 's_ya_li', 's_zu_zong',
  's_ni_shi', 's_na_wo', 's_xian_fa'
]);

function playCard(room, p, action) {
  const card = getCard(action.cardId);
  const handKey = card.deck === 'sheng' ? 'sheng' : 'hairen';
  if (card.deck === 'haoxi') throw new GameError('【好似】不能主动打出');
  if (card.responseOnly) throw new GameError('这张牌只能在反制窗口打出');
  const idx = p.hand[handKey].indexOf(card.id);
  if (idx < 0) throw new GameError('你手里没有这张牌');

  const targets = validateTargets(room, p, card, action);

  // 【我是小丑】生效期间，所有需要目标的牌只能打向小丑
  let redirected = false;
  if (room.taunt && room.taunt !== p.id && card.target !== 'none') {
    const clown = playerById(room, room.taunt);
    if (clown && clown.alive) {
      targets[0] = clown;
      if (card.target === 'two') targets[1] = clown;
      redirected = true;
      log(room, `【我是小丑】生效：目标被迫改为 ${clown.name}`);
    }
  }
  if (card.deck === 'hairen' && !room.demo) {
    const ok = card.target === 'none'
      ? canPlayHairenNoTarget(room, p, card)
      : canPlayHairen(room, p, card, targets[0]);
    if (!ok) throw new GameError(`目标不满足这张【害人精】的条件：${card.name} → ${targets[0] ? targets[0].name : '?'}`);
  }
  if (card.id === 's_na_wo' && !room.opening) {
    throw new GameError('只可在每轮第一个人行动前打出');
  }
  if (card.id === 's_xian_fa' && !redirected) {
    const allowed = playersActingAfter(room, p);
    if (!allowed.some((t) => t.id === targets[0].id)) {
      throw new GameError('只能束缚在你之后行动的玩家（你是最后一个则只能选第一个行动的人）');
    }
  }
  if (card.id === 'h_xiao_sheng' || card.id === 'h_le_ji') {
    if (room.round < 3) throw new GameError('第 3 轮后才能使用');
  }
  if (card.id === 'h_yi_qing' && room.round < 5) throw new GameError('第 5 轮后才能使用');
  if (card.id === 'h_ji_hua' && room.round < 8) throw new GameError('第 8 轮才能使用');

  const canAmp = AMPLIFIABLE.has(card.id);
  const buffMult = p.flags.buffMult || 1;
  const useBuff = card.deck === 'sheng' && card.id !== 's_die_buff' && buffMult > 1 && canAmp;
  if (useBuff) {
    p.flags.buffMult = 1;
    room.tableCards = room.tableCards.filter((tc) => !(tc.cardId === 's_die_buff' && tc.targetId === p.id));
  } else if (card.deck === 'sheng' && card.id !== 's_die_buff' && buffMult > 1 && !canAmp) {
    log(room, `【${card.name}】不受增幅影响，${p.name} 的 BUFF 保留`);
  }
  room.opening = false;

  p.hand[handKey].splice(idx, 1);
  if (card.deck === 'sheng') {
    p.stats.shengPlayed += 1;
    if (room.turnCtx) room.turnCtx.shengPlayed = true;
  } else {
    p.stats.hairenPlayed += 1;
  }

  const tName = targets.map((t) => t.name).join(' 和 ');
  log(room, `${p.name} 打出一张牌${tName ? '，指向 ' + tName : ''}…`);

  // 进入展示流程：牌背 → 1 秒后翻面 → 反制窗口 → 结算
  room.reveal = {
    id: 'r' + (room.seq + 1),
    cardId: card.id,
    actorId: p.id,
    targetIds: targets.map((t) => t.id),
    kind: 'card',
    parent: null,
    rootOriginalTargets: targets.map((t) => t.id),
    stage: 'back',
    responseMs: room.settings.responseMs,
    mult: useBuff ? buffMult : 1,
    action: { guess: action.guess, choice: action.choice },
    passed: [],
    createdAt: Date.now()
  };
  room.phase = 'reveal';
}

// ───────────────────────── 展示 / 反制窗口 ─────────────────────────
function revealFace(room) {
  const rev = room.reveal;
  if (!rev || rev.stage !== 'back') return;
  rev.stage = 'window';
  rev.endsAt = Date.now() + rev.responseMs;
  const card = getCard(rev.cardId);
  const actor = playerById(room, rev.actorId);
  log(room, `🃏 ${actor ? actor.name : '?'} 的【${card.name}】翻开了`);
}

function rootReveal(rev) {
  let r = rev;
  while (r && r.parent) r = r.parent;
  return r;
}

// objection 可选的目标：除“最初出牌者”和“最初被指向者”之外的所有在场玩家
function objectionEligible(room, root) {
  return alivePlayers(room).filter((x) => x.id !== root.actorId && !root.rootOriginalTargets.includes(x.id));
}

function canRespondWith(room, p, card) {
  const rev = room.reveal;
  if (!rev || rev.stage !== 'window') return false;
  if (!p.alive || p.id === rev.actorId) return false;
  if (!card.responseOnly || !p.hand.sheng.includes(card.id)) return false;
  const played = getCard(rev.cardId);
  if (card.id === 's_xiao_chou' || card.id === 's_ni_hao_sao') return played.deck === 'sheng';
  if (card.id === 's_objection') {
    if (!rev.targetIds.includes(p.id)) return false;
    return objectionEligible(room, rootReveal(rev)).length > 0;
  }
  return false;
}

function respond(room, p, action) {
  const rev = room.reveal;
  if (!rev) throw new GameError('现在没有可反制的牌');
  if (rev.stage !== 'window') throw new GameError('牌还没翻开，稍等一下');
  const card = getCard(action.cardId);
  if (!canRespondWith(room, p, card)) throw new GameError('这张反制牌现在打不出去');
  p.hand.sheng.splice(p.hand.sheng.indexOf(card.id), 1);
  p.stats.shengPlayed += 1;
  rev.countered = true;
  log(room, `${p.name} 打出反制【${card.name}】`);

  const root = rootReveal(rev);
  const base = {
    id: 'r' + (room.seq + 1) + '_c',
    cardId: card.id,
    actorId: p.id,
    targetIds: [],
    parent: rev,
    rootOriginalTargets: root.rootOriginalTargets,
    stage: 'back',
    responseMs: room.settings.responseMs,
    mult: 1,
    action: {},
    passed: [],
    createdAt: Date.now()
  };
  if (card.id === 's_objection') {
    const eligible = objectionEligible(room, root);
    const t = playerById(room, action.targetId);
    if (!t || !eligible.some((x) => x.id === t.id)) {
      throw new GameError('请选择一名可以转移的玩家');
    }
    base.kind = 'objection';
    base.targetIds = [t.id];
    base.chosenTargetId = t.id;
    log(room, `${p.name} 的 objection 指向了 ${t.name}`);
  } else if (card.id === 's_xiao_chou') {
    base.kind = 'cancel';
    log(room, `${p.name} 的【你个小丑】进入反制窗口`);
  } else if (card.id === 's_ni_hao_sao') {
    base.kind = 'reflect';
    log(room, `${p.name} 的【你好骚啊】进入反制窗口`);
  }
  room.reveal = base;
  room.phase = 'reveal';
}

function passResponse(room, p) {
  const rev = room.reveal;
  if (!rev || rev.stage !== 'window') throw new GameError('现在不在反制窗口');
  if (p.id === rev.actorId) throw new GameError('出牌的人不能反制自己');
  if (!rev.passed.includes(p.id)) {
    rev.passed.push(p.id);
    log(room, `${p.name} 不出反制`);
  }
}

const PERSIST = { s_ha_qi: 'permanent', s_na_wo: 'round', s_xian_fa: 'round', s_die_buff: 'buff' };

function randomSpot(room) {
  return {
    x: Math.round((12 + room.rng() * 76) * 10) / 10,
    y: Math.round((12 + room.rng() * 76) * 10) / 10,
    rotate: Math.round((-10 + room.rng() * 20) * 10) / 10
  };
}

function addTableCard(room, card, actor, targets) {
  const persistent = PERSIST[card.id] || null;
  const spot = randomSpot(room);
  const targetId = persistent
    ? ((card.id === 's_na_wo' || card.id === 's_die_buff') ? actor.id : (targets[0] ? targets[0].id : null))
    : null;
  room.tableCards.push({
    uid: 'c' + room.seq + '_' + room.tableCards.length,
    cardId: card.id,
    actorId: actor.id,
    targetId,
    persistent,
    x: spot.x,
    y: spot.y,
    rotate: spot.rotate,
    round: room.round
  });
  if (room.tableCards.length > 24) room.tableCards.shift();
}

function resolveReveal(room, cancelled) {
  const rev = room.reveal;
  if (!rev) return;
  if (rev.kind && rev.kind !== 'card') {
    room.reveal = null;
    room.phase = 'act';
    const blocked = cancelled || rev.cancelled;
    const parent = rev.parent || null;
    const cname = getCard(rev.cardId).name;
    log(room, `【${cname}】${blocked ? '被反制，没有生效' : '生效'}`);
    if (blocked) {
      room.reveal = parent;
      if (parent) resolveReveal(room, false);
      return;
    }
    if (rev.kind === 'objection') {
      const root = rootReveal(rev);
      root.targetIds = [rev.chosenTargetId];
      root.countered = true;
      room.reveal = root;
      resolveReveal(room, false);
      return;
    }
    if (rev.kind === 'cancel') {
      if (parent) {
        parent.cancelled = true;
        drawHairen(room, playerById(room, rev.actorId), 1, '你个小丑');
        drawHairen(room, playerById(room, parent.actorId), 1, '你个小丑');
      }
      room.reveal = parent;
      if (parent) resolveReveal(room, false);
      return;
    }
    if (rev.kind === 'reflect') {
      if (parent) parent.targetIds = [parent.actorId];
      room.reveal = parent;
      if (parent) resolveReveal(room, false);
      return;
    }
    return;
  }
  room.reveal = null;
  room.phase = 'act';
  const actor = playerById(room, rev.actorId);
  const card = getCard(rev.cardId);
  const after = () => {
    if (rev.noTurnAdvance) {
      room.phase = 'act';
      room.opening = true;
      return;
    }
    finishTurn(room);
  };
  if (cancelled || rev.cancelled) {
    log(room, `【${card.name}】没有生效`);
    room.lastEffect = {
      id: 'fx' + room.seq + '_' + Date.now(), ts: Date.now(),
      cardId: card.id, name: card.name, text: card.text,
      actorName: actor ? actor.name : '', outcome: '被反制'
    };
    after();
    return;
  }
  if (!actor || !actor.alive) return after();
  const targets = rev.targetIds.map((id) => playerById(room, id)).filter((t) => t && t.alive);
  if (room.demo && card.deck === 'hairen') {
    log(room, `（试玩模式：【${card.name}】暂无效果）`);
    after();
    return;
  }
  room.defaultCont = after;
  room.resolveDeaths = [];
  const ctx = {
    room, actor, card,
    target: targets[0] || null,
    target2: targets[1] || null,
    targets,
    action: rev.action,
    mult: rev.mult
  };
  const fn = EFFECTS[card.id];
  if (fn) fn(ctx);
  const deaths = room.resolveDeaths || [];
  room.resolveDeaths = null;
  // 【压力你】收回手中、【我想做个好人】洗回牌库，都不留在桌面上
  if (card.id !== 's_ya_li' && card.id !== 's_hao_ren') {
    addTableCard(room, card, actor, targets);
  } else if (card.id === 's_ya_li') {
    log(room, `${actor.name} 收回了【压力你！】`);
  }
  let text = card.text || '';
  if (deaths.length) text += (text ? '\n' : '') + deaths.map((d) => '💀 ' + d).join('\n');
  room.lastEffect = {
    id: 'fx' + room.seq + '_' + Date.now(), ts: Date.now(),
    cardId: card.id, name: card.name, text,
    actorName: actor.name, outcome: '生效', deaths: deaths.length,
    countered: !!rev.countered
  };
  if (room.phase === 'ended') return;
  if (room.pending) return;
  after();
}


function playersActingAfter(room, actor) {
  const idx = room.order.indexOf(actor.id);
  if (idx === -1) return [];
  const after = room.order.slice(idx + 1)
    .map((id) => playerById(room, id))
    .filter((p) => p && p.alive);
  if (after.length) return after;
  for (const id of room.order) {
    const p = playerById(room, id);
    if (p && p.alive && p.id !== actor.id) return [p];
  }
  return [];
}

function validateTargets(room, p, card, action) {  const need = card.target;
  const pick = [];
  if (need === 'none') return pick;
  const ids = need === 'two' ? [action.targetId, action.target2Id] : [action.targetId];
  for (const id of ids) {
    const t = playerById(room, id);
    if (!t || !t.alive) throw new GameError('请选择一个还在场的玩家');
    if (t.id === p.id && card.id !== 's_mo_tou') throw new GameError('不能选择自己');
    pick.push(t);
  }
  if (need === 'two' && pick[0].id === pick[1].id) throw new GameError('请选择两名不同的玩家');
  if (need === 'card') {
    if (!action.guess) throw new GameError('请猜一张牌');
  }
  return pick;
}

// ───────────────────────── 回合推进 ─────────────────────────
function finishTurn(room) {
  if (room.phase === 'ended') return;
  const p = current(room);
  if (!p || !p.alive) return stepTurn(room);

  if (!room.turnCtx.shengPlayed) p.stats.missedSheng += 1;
  else p.stats.missedSheng = 0;

  // 抽牌已改为每轮开始时进行，回合结束不再抽牌
  if (room.phase === 'ended') return;
  if (room.pending) { room.cont = () => stepTurn(room); return; }
  stepTurn(room);
}

function stepTurn(room) {
  if (room.phase === 'ended') return;
  let pos = room.turnPos + 1;
  while (pos < room.order.length) {
    const p = playerById(room, room.order[pos]);
    if (p && p.alive) break;
    pos += 1;
  }

  if (pos < room.order.length) {
    room.turnPos = pos;
    room.turn = playerById(room, room.order[pos]).seat;
    startTurn(room);
    return;
  }

  // 走完一轮
  const completed = room.round;
  room.round += 1;
  room.taunt = null;
  // 本回合结束的持续效果：牌散落到桌面随机位置
  for (const tc of room.tableCards) {
    if (tc.persistent === 'round') {
      const spot = randomSpot(room);
      tc.persistent = null;
      tc.targetId = null;
      tc.x = spot.x;
      tc.y = spot.y;
      tc.rotate = spot.rotate;
    }
  }
  room.order = room.order.filter((id) => {
    const p = playerById(room, id);
    return p && p.alive;
  });

  // 试玩模式：第 6 轮结束就收尾
  if (room.demo && completed >= 6) {
    room.round = completed; // 停在刚打完的那一轮
    room.phase = 'ended';
    room.demoEnd = true;
    room.winnerIds = [];
    room.pending = null;
    room.cont = null;
    log(room, `🎬 试玩结束：第 ${completed} 轮结束`);
    return;
  }

  runRoundStart(room, room.round, () => {
    if (room.phase === 'ended') return;
    room.order = room.order.filter((id) => {
      const p = playerById(room, id);
      return p && p.alive;
    });
    if (room.order.length === 0) return checkWin(room);
    room.turnPos = 0;
    room.turn = playerById(room, room.order[0]).seat;
    room.opening = true; // 新的一轮开始，第一个人行动前
    startTurn(room);
  });
}

// 每轮开始：全员按顺位抽牌（第 5 轮起额外抽【好似】）
function runRoundStart(room, round, done) {
  const items = [];
  for (const id of room.order) {
    const p = playerById(room, id);
    if (!p || !p.alive) continue;
    items.push([id, 'sheng']);
    if (round >= 5) items.push([id, 'haoxi']);
  }
  let i = 0;
  function next() {
    while (i < items.length) {
      const [pid, kind] = items[i];
      i += 1;
      const p = playerById(room, pid);
      if (!p || !p.alive) continue;
      room.defaultCont = next;
      if (kind === 'sheng') {
        if (p.flags.skipNextRoundDraw) {
          p.flags.skipNextRoundDraw = false;
          log(room, `${p.name} 因为【压力你】跳过了本轮抽牌`);
          continue;
        }
        drawSheng(room, p, 1, `第 ${round} 轮开始`);
      } else {
        drawHaoxi(room, p, `第 ${round} 轮开始`);
      }
      if (room.phase === 'ended') return;
      if (room.pending) return;
    }
    room.defaultCont = null;
    done();
  }
  room.defaultCont = next;
  log(room, `—— 第 ${round} 轮开始，按顺位抽牌 ——`);
  next();
}

// ───────────────────────── 提问 / 投票 ─────────────────────────
function startAsk(room, { question, options, required, meta, cont }) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 'q' + (room.seq + 1),
    type: 'ask',
    question,
    options,
    required,
    answers: {},
    meta: meta || {}
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `❓ ${question}`);
}

function startVote(room, { question, required, meta, cont }) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 'v' + (room.seq + 1),
    type: 'vote',
    question,
    options: [],
    required,
    answers: {},
    meta: meta || {}
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `🗳️ ${question}`);
}

// ───────────────────────── 赌博默示录 / 巴巴尔 ─────────────────────────
const RPS_BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
function rpsResult(a, b) {
  if (a === b) return 'draw';
  return RPS_BEATS[a] === b ? 'win' : 'lose';
}

function startRps(room, victim, cont) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 'r' + (room.seq + 1),
    type: 'rps-setup',
    question: `${victim.name} 抽到【赌博默示录】：选对手、押注和手势`,
    options: [],
    required: [victim.id],
    answers: {},
    meta: { victimId: victim.id, deadline: Date.now() + 60000 }
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `🎲 ${victim.name} 要赌一局`);
}

function startCustomBet(room, victim, cont) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 'c' + (room.seq + 1),
    type: 'custom-write',
    question: `${victim.name} 自定义赌局：60 秒内写下赌什么，并指定裁判`,
    options: [],
    required: [victim.id],
    answers: {},
    meta: { victimId: victim.id, deadline: Date.now() + 60000 }
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `🎲 ${victim.name} 选择自定义赌局`);
}

function startLine(room, victim, cont) {
  const others = alivePlayers(room).filter((p) => p.id !== victim.id);
  if (!others.length) {
    log(room, `${victim.name} 抽到【巴巴尔】，但场上没有别人，直接存活`);
    if (cont) cont();
    return;
  }
  room.phase = 'resolve';
  room.pending = {
    id: 'b' + (room.seq + 1),
    type: 'line-write',
    question: `${victim.name} 写一句名句，并消去其中一部分`,
    options: [],
    required: [victim.id],
    answers: {},
    meta: { victimId: victim.id, deadline: Date.now() + 60000 }
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `🎤 ${victim.name} 要出一道名句题`);
}

function startCrash(room, victim, cont) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 'n' + (room.seq + 1),
    type: 'crash-number',
    question: `${victim.name} 报一下你身上物件总数（不含身体部位与服饰）`,
    options: [],
    required: [victim.id],
    answers: {},
    meta: { victimId: victim.id, deadline: Date.now() + 60000 }
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `🎒 ${victim.name} 要报物件总数`);
}

function endMini(room, cont) {
  room.pending = null;
  room.cont = null;
  room.phase = 'act';
  if (cont) cont();
}

function normalizeLine(s) {
  return String(s || '').replace(/[\s，。！？、,.!?~～"'“”‘’]/g, '').toLowerCase();
}

// 「野史就是要野」：目标打字编故事，没有硬性时限；2 分钟后其他人可投票打断
function startStory(room, { actor, target, cont }) {
  if (room.phase === 'ended') return;
  room.phase = 'resolve';
  room.pending = {
    id: 's' + (room.seq + 1),
    type: 'story',
    question: `${target.name} 必须编一个不少于 30 字的故事；2 分钟后其他人可以投票打断`,
    options: [],
    required: [target.id],
    answers: {},
    meta: {
      targetId: target.id,
      actorId: actor.id,
      minChars: 30,
      createdAt: Date.now(),
      votes: []
    }
  };
  room.cont = cont || room.defaultCont || null;
  log(room, `📝 ${target.name} 开始编故事，其他人 2 分钟后可以投票打断`);
}

// 写完后进入全场评审：每个人阅读、投票、关闭；最多 60 秒
function startReview(room, target, story) {
  const voters = alivePlayers(room).filter((p) => p.id !== target.id);
  room.pending = {
    id: 'v' + (room.seq + 1),
    type: 'review',
    question: `${target.name} 的野史，大家是否认可？`,
    options: ['yes', 'no'],
    required: voters.map((p) => p.id),
    answers: {},
    closed: [target.id],
    meta: {
      targetId: target.id,
      story,
      createdAt: Date.now(),
      deadline: Date.now() + 60000
    }
  };
  room.phase = 'resolve';
  log(room, `📖 ${target.name} 的野史写完了，全场评审（最多 60 秒）`);
  if (!voters.length) resolveReview(room);
}

function maybeFinishReview(room) {
  const pend = room.pending;
  if (!pend || pend.type !== 'review') return;
  if (pend.required.every((id) => pend.closed.includes(id))) resolveReview(room);
}

function resolveReview(room) {
  const pend = room.pending;
  if (!pend || pend.type !== 'review') return;
  const cont = room.cont;
  room.pending = null;
  room.cont = null;
  room.phase = 'act';
  const t = playerById(room, pend.meta.targetId);
  let yes = 0;
  let no = 0;
  for (const v of Object.values(pend.answers)) {
    if (v === 'yes') yes += 1;
    else if (v === 'no') no += 1;
  }
  const reject = no > yes;
  log(room, `评审：认可 ${yes} / 不认可 ${no} → ${reject ? '不通过' : '通过'}`);
  if (reject && t && t.alive) {
    log(room, `${t.name} 的野史不被认可，抽 3 张【好似】`);
    room.defaultCont = cont;
    for (let i = 0; i < 3; i++) {
      if (room.phase === 'ended' || !t.alive) break;
      drawHaoxi(room, t, '野史就是要野');
    }
    room.defaultCont = null;
  }
  if (room.phase !== 'ended' && !room.pending && cont) cont();
}

function resolveStory(room, ok) {
  const pend = room.pending;
  if (!pend || pend.type !== 'story') return;
  const cont = room.cont;
  room.pending = null;
  room.cont = null;
  room.phase = 'act';
  const t = playerById(room, pend.meta.targetId);
  if (ok) {
    log(room, `✅ ${t.name} 把野史编完了`);
  } else if (t) {
    log(room, `❌ ${t.name} 的故事没编成，抽 3 张【好似】`);
    room.defaultCont = cont;
    for (let i = 0; i < 3; i++) {
      if (room.phase === 'ended' || !t.alive) break;
      drawHaoxi(room, t, '野史就是要野');
    }
    room.defaultCont = null;
  }
  if (room.phase !== 'ended' && !room.pending && cont) cont();
}

function storyNeedVotes(room, pend) {
  const others = alivePlayers(room).filter((p) => p.id !== pend.meta.targetId);
  return Math.floor(others.length / 2) + 1;
}

function voteInterruptStory(room, p) {
  const pend = room.pending;
  if (!pend || pend.type !== 'story') throw new GameError('现在没有可打断的故事');
  if (p.id === pend.meta.targetId) throw new GameError('不能打断自己');
  const waited = Date.now() - pend.meta.createdAt;
  if (waited < 120000) throw new GameError('开局 2 分钟后才能投票打断');
  if (pend.meta.votes.includes(p.id)) throw new GameError('你已经投过票了');
  pend.meta.votes.push(p.id);
  const need = storyNeedVotes(room, pend);
  log(room, `${p.name} 投票打断（${pend.meta.votes.length}/${need}）`);
  if (pend.meta.votes.length >= need) resolveStory(room, false);
}

// 轮询/操作前调用：处理回合超时，避免有人掉线锁死整局
function autoTimedPending(room) {
  const pend = room.pending;
  if (!pend) return;
  const cont = room.cont;
  const victim = playerById(room, pend.meta.victimId);
  if (pend.type === 'rps-setup') {
    if (victim && victim.alive) eliminate(room, victim, '赌局超时没下注');
  } else if (pend.type === 'rps-pick') {
    const target = playerById(room, pend.required[0]);
    if (target) {
      const gestures = ['rock', 'scissors', 'paper'];
      submitPending(room, target, { type: 'rps-pick', gesture: gestures[Math.floor(room.rng() * 3)] });
      return;
    }
  } else if (pend.type === 'custom-write') {
    if (victim && victim.alive) eliminate(room, victim, '赌局超时没写内容');
  } else if (pend.type === 'line-write') {
    if (victim && victim.alive) eliminate(room, victim, '名句题超时没出题');
  } else {
    log(room, '超时，判定存活');
  }
  if (room.phase !== 'ended') endMini(room, cont);
  else { room.pending = null; room.cont = null; }
}

function tick(room) {
  if (room.phase === 'ended') return;
  if (room.phase === 'setup') {
    if (room.setup && Date.now() >= room.setup.deadline) resolveSetup(room);
    return;
  }
  if (room.pending && room.pending.type === 'review') {
    if (Date.now() >= room.pending.meta.deadline) {
      for (const id of room.pending.required) {
        if (!room.pending.closed.includes(id)) room.pending.closed.push(id);
      }
      resolveReview(room);
    }
    return;
  }
  if (room.pending && room.pending.meta && room.pending.meta.deadline
      && ['rps-setup', 'rps-pick', 'custom-write', 'custom-judge', 'line-write', 'line-guess', 'crash-number'].includes(room.pending.type)) {
    if (Date.now() >= room.pending.meta.deadline) autoTimedPending(room);
    return;
  }
  if (room.phase !== 'act') return;
  if (!room.turnDeadline) return;
  if (Date.now() < room.turnDeadline) return;
  const p = current(room);
  room.turnDeadline = 0;
  if (!p || !p.alive) return;
  log(room, `⌛ ${p.name} 超时未行动，自动认命抽牌`);
  passTurn(room, p);
}

function submitPending(room, p, action) {
  const pend = room.pending;
  if (!pend) throw new GameError('现在没有待回答的问题');
  if (action.pendingId && action.pendingId !== pend.id) throw new GameError('这个问题已经结束了');

  if (pend.type === 'review') {
    if (action.type === 'review-vote') {
      if (!pend.required.includes(p.id)) throw new GameError('你不需要参与评审');
      if (pend.answers[p.id]) throw new GameError('你已经投过票了');
      pend.answers[p.id] = action.value === 'yes' ? 'yes' : 'no';
      log(room, `${p.name} 投了「${action.value === 'yes' ? '认可' : '不认可'}」`);
      maybeFinishReview(room);
      return;
    }
    if (action.type === 'review-close') {
      if (!pend.required.includes(p.id)) throw new GameError('你不需要参与评审');
      if (!pend.closed.includes(p.id)) pend.closed.push(p.id);
      maybeFinishReview(room);
      return;
    }
    throw new GameError('请先投票或关闭');
  }

  if (pend.type === 'rps-setup') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你下注');
    const t = playerById(room, action.targetId);
    if (!t || !t.alive || t.id === p.id) throw new GameError('请选择另一名在场玩家');
    const bet = action.bet;
    if (!['win', 'lose', 'draw'].includes(bet)) throw new GameError('请选择押注结果');
    if (!RPS_BEATS[action.gesture]) throw new GameError('请选择猜拳手势');
    const victim = playerById(room, pend.meta.victimId);
    if (!victim || !victim.alive) { endMini(room, room.cont); return; }
    pend.type = 'rps-pick';
    pend.required = [t.id];
    pend.answers = {};
    pend.question = `${t.name} 选择猜拳手势`;
    pend.meta = {
      victimId: victim.id,
      targetId: t.id,
      bet,
      victimGesture: action.gesture,
      deadline: Date.now() + 60000
    };
    const betText = { win: '自己赢', lose: '自己输', draw: '平局' }[bet];
    log(room, `${victim.name} 和 ${t.name} 猜拳，押${betText}`);
    return;
  }

  if (pend.type === 'rps-pick') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你出手势');
    const gesture = action.gesture;
    if (!RPS_BEATS[gesture]) throw new GameError('请选择猜拳手势');
    const victim = playerById(room, pend.meta.victimId);
    const target = playerById(room, pend.meta.targetId);
    const outcome = rpsResult(pend.meta.victimGesture, gesture);
    const label = { win: '赢', lose: '输', draw: '平' };
    log(room, `猜拳：${victim.name} 出${label[outcome]}（押${label[pend.meta.bet]}）`);
    const cont = room.cont;
    if (outcome !== pend.meta.bet) {
      if (victim && victim.alive) eliminate(room, victim, `赌局没押中，实际是${label[outcome]}`);
    } else {
      log(room, `${victim.name} 押中了，赌局存活`);
    }
    if (room.phase !== 'ended') endMini(room, cont);
    else { room.pending = null; room.cont = null; }
    return;
  }

  if (pend.type === 'custom-write') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你写赌局');
    const text = String(action.text || '').trim();
    if (text.length < 2) throw new GameError('写一下赌什么');
    const ref = playerById(room, action.refereeId);
    if (!ref || !ref.alive || ref.id === p.id) throw new GameError('请选择另一名在场玩家当裁判');
    const victim = playerById(room, pend.meta.victimId);
    if (!victim || !victim.alive) { endMini(room, room.cont); return; }
    pend.type = 'custom-judge';
    pend.required = [ref.id];
    pend.answers = {};
    pend.question = `裁判 ${ref.name} 判定：${text}`;
    pend.meta = {
      victimId: victim.id,
      refereeId: ref.id,
      text,
      deadline: Date.now() + 60000
    };
    log(room, `${victim.name} 的赌局：${text}（裁判 ${ref.name}）`);
    return;
  }

  if (pend.type === 'custom-judge') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你裁判');
    const lose = action.value === 'lose';
    const victim = playerById(room, pend.meta.victimId);
    log(room, `裁判判定：${victim.name} ${lose ? '输' : '赢'}`);
    const cont = room.cont;
    if (lose && victim && victim.alive) eliminate(room, victim, '赌局被裁判判负');
    if (room.phase !== 'ended') endMini(room, cont);
    else { room.pending = null; room.cont = null; }
    return;
  }

  if (pend.type === 'line-write') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你出题');
    const full = String(action.full || '').trim();
    const blank = String(action.blank || '').trim();
    if (full.length < 2 || !blank || !full.includes(blank)) {
      throw new GameError('名句里必须包含你要消去的那部分');
    }
    const victim = playerById(room, pend.meta.victimId);
    if (!victim || !victim.alive) { endMini(room, room.cont); return; }
    const mask = full.replace(blank, '___');
    const others = alivePlayers(room).filter((q) => q.id !== victim.id);
    if (!others.length) {
      log(room, '没有其他人可答，存活');
      endMini(room, room.cont);
      return;
    }
    pend.type = 'line-guess';
    pend.required = others.map((q) => q.id);
    pend.answers = {};
    pend.question = `${victim.name} 的名句题：${mask}`;
    pend.meta = {
      victimId: victim.id,
      full,
      blank,
      mask,
      deadline: Date.now() + 60000
    };
    log(room, `🎤 名句题：${mask}`);
    return;
  }

  if (pend.type === 'line-guess') {
    if (!pend.required.includes(p.id)) throw new GameError('你不需要回答');
    if (Object.prototype.hasOwnProperty.call(pend.answers, p.id)) throw new GameError('你已经答过了');
    const ans = String(action.text || '').trim();
    pend.answers[p.id] = ans;
    const victim = playerById(room, pend.meta.victimId);
    if (ans && normalizeLine(ans) === normalizeLine(pend.meta.blank)) {
      const cont = room.cont;
      log(room, `${p.name} 答对了：${pend.meta.blank}`);
      if (victim && victim.alive) eliminate(room, victim, '名句被接上了');
      if (room.phase !== 'ended') endMini(room, cont);
      else { room.pending = null; room.cont = null; }
      return;
    }
    if (pend.required.every((id) => Object.prototype.hasOwnProperty.call(pend.answers, id))) {
      const cont = room.cont;
      log(room, '没人接上，存活');
      endMini(room, cont);
    } else if (action.pass) {
      log(room, `${p.name} 弃权`);
    } else {
      log(room, `${p.name} 没答对`);
    }
    return;
  }

  if (pend.type === 'crash-number') {
    if (!pend.required.includes(p.id)) throw new GameError('现在不该你报数');
    const n = Number(action.value);
    if (!Number.isFinite(n) || n < 0) throw new GameError('报一个数字');
    const victim = playerById(room, pend.meta.victimId);
    const cont = room.cont;
    log(room, `${p.name} 报物件总数：${n}`);
    if ([2, 4, 24].includes(n) && victim && victim.alive) {
      eliminate(room, victim, `物件总数是 ${n}`);
    } else {
      log(room, `${p.name} 的物件总数不触发，存活`);
    }
    if (room.phase !== 'ended') endMini(room, cont);
    else { room.pending = null; room.cont = null; }
    return;
  }

  if (!pend.required.includes(p.id)) throw new GameError('你不需要回答这个问题');
  if (Object.prototype.hasOwnProperty.call(pend.answers, p.id)) throw new GameError('你已经回答过了');

  if (pend.type === 'story') {
    const text = String(action.text || '').trim();
    if (text.length < pend.meta.minChars) throw new GameError(`故事至少要 ${pend.meta.minChars} 个字`);
    const target = playerById(room, pend.meta.targetId);
    startReview(room, target, text);
    return;
  }

  if (pend.type === 'ask') {
    if (!pend.options.includes(action.value)) throw new GameError('无效的回答');
    pend.answers[p.id] = action.value;
  } else {
    const t = playerById(room, action.targetId);
    if (!t || !t.alive) throw new GameError('请选择一个还在场的玩家');
    if (t.id === p.id) throw new GameError('不能投自己');
    pend.answers[p.id] = t.id;
  }

  const all = pend.required.every((id) => Object.prototype.hasOwnProperty.call(pend.answers, id));
  if (!all) return;
  applyPending(room);
}

function applyPending(room) {
  const pend = room.pending;
  const cont = room.cont;
  room.pending = null;
  room.cont = null;
  room.phase = 'act';

  let result = null;
  if (pend.type === 'vote') {
    const tally = {};
    for (const id of Object.values(pend.answers)) tally[id] = (tally[id] || 0) + 1;
    let best = 0;
    let winners = [];
    for (const [id, n] of Object.entries(tally)) {
      if (n > best) { best = n; winners = [id]; }
      else if (n === best) winners.push(id);
    }
    result = winners.length === 1 ? winners[0] : null;
    const names = Object.entries(tally).map(([id, n]) => `${playerById(room, id).name} ${n}票`).join('，') || '无人投票';
    log(room, `投票结果：${names} → ${result ? playerById(room, result).name + ' 被选中' : '平票，无人被选中'}`);
  } else {
    result = pend.answers[pend.required[0]];
    log(room, `回答：${result === 'yes' ? '是' : '否'}`);
  }

  const resume = RESUME[pend.meta.resume];
  room.defaultCont = cont || null;
  if (resume) resume(room, result, pend.meta);
  room.defaultCont = null;

  if (room.phase !== 'ended' && !room.pending && cont) {
    cont();
  }
}

const RESUME = {
  tiao_zhan(room, result, meta) {
    if (result === 'yes') {
      const t = playerById(room, meta.targetId);
      if (t && t.alive) drawHaoxi(room, t, '挑战失败，破防了');
    }
  },
  vote_quiet(room, winner, meta) {
    if (winner && winner === meta.victimId) {
      const v = playerById(room, winner);
      if (v && v.alive) eliminate(room, v, '被认为是最安静的人');
    }
  },
  vote_peng(room, winner) {
    if (winner) {
      const v = playerById(room, winner);
      if (v && v.alive) eliminate(room, v, '被认为是最膨胀的人');
    }
  },
  vote_young(room, winner) {
    if (winner) {
      const v = playerById(room, winner);
      if (v && v.alive) eliminate(room, v, '被认为年龄最小');
    }
  },
  vote_weak(room, winner, meta) {
    if (winner && winner === meta.victimId) {
      const v = playerById(room, winner);
      if (v && v.alive) eliminate(room, v, '被认为体力最虚');
    }
  },
  vote_strong(room, winner, meta) {
    if (winner && winner === meta.victimId) {
      const v = playerById(room, winner);
      if (v && v.alive) eliminate(room, v, '被认为最健壮 / 胡子最多');
    }
  },
  enclosed(room, result, meta) {
    if (result === 'yes') {
      const v = playerById(room, meta.victimId);
      if (v && v.alive) eliminate(room, v, '场地较为封闭');
    }
  }
};

// ───────────────────────── 卡牌效果 ─────────────────────────
function needed(room, p, cardId, targetId) {
  return playerById(room, targetId);
}

const EFFECTS = {
  // ── 出生 ──
  s_xing_shan({ room, actor, target, mult, card }) {
    drawHaoxi(room, target, `${actor.name} 的【${card.name}】`);
    if (mult > 1 && target.alive) drawHaoxi(room, target, `${actor.name} 的【${card.name}】（翻倍）`);
  },

  s_tiao_zhan({ room, actor, target, mult }) {
    const f = target.flags;
    if (!f.shrink) f.shrink = { stacks: 0, until: 0 };
    f.shrink.stacks += mult;
    f.shrink.until = Math.max(f.shrink.until, room.round - 1) + 2 * mult;
    log(room, `${target.name} 的名字和头像缩小了（${f.shrink.stacks} 层，持续到第 ${f.shrink.until} 轮）`);
  },

  s_ye_shi({ room, actor, target }) {
    startStory(room, { actor, target });
  },

  s_da_tang({ room, mult }) {
    for (const p of alivePlayers(room)) {
      drawSheng(room, p, 1 * mult, '大唐盛世');
      if (room.phase === 'ended') return;
      drawHairen(room, p, 1 * mult, '大唐盛世');
    }
  },

  s_yuan_zi_dan({ room, actor }) {
    let moved = 0;
    for (const p of room.players) {
      moved += p.hand.sheng.length;
      for (const id of p.hand.sheng) room.decks.sheng.push(id);
      p.hand.sheng = [];
    }
    shuffle(room.decks.sheng, room.rng);
    log(room, `原子弹落下：${moved} 张【出生】被洗回牌库`);
  },

  s_xiao_chou({ room, actor, target }) {
    if (target.hand.sheng.length > 0) {
      const i = Math.floor(room.rng() * target.hand.sheng.length);
      target.hand.sheng.splice(i, 1);
      log(room, `${target.name} 的一张【出生】作废了`);
    }
    drawHairen(room, actor, 1, '你个小丑');
    drawHairen(room, target, 1, '你个小丑');
  },

  s_die_buff({ room, actor }) {
    actor.flags.buffMult = (actor.flags.buffMult || 1) * 2;
    log(room, `${actor.name} 叠了个 BUFF：下一张可增幅的【出生】变为 ${actor.flags.buffMult} 倍`);
  },

  s_ni_shi({ room, actor, mult }) {
    drawHairen(room, actor, 1 * (mult || 1), '你是出生吗');
  },

  s_ha_qi({ room, actor, target }) {
    target.flags.noHairenFrom.push(actor.id);
    log(room, `${target.name} 被哈气吓到，再也无法对 ${actor.name} 使用【害人精】`);
  },

  s_xiang_yao({ room, actor, target, action, mult }) {
    const choice = action.choice === 'hairen' ? 'hairen' : 'sheng';
    if (choice === 'hairen') {
      drawHairen(room, target, 1 * mult, `看你是想要了（${actor.name}）`);
      if (hasKillCondition(room, target)) {
        eliminate(room, target, '被塞了致命的【害人精】', actor.id);
      }
    } else {
      drawSheng(room, target, 1 * mult, `看你是想要了（${actor.name}）`);
      target.stats.shengReceived += 1;
      if (room.turnCtx) room.turnCtx.givers.push(actor.id);
    }
  },

  s_mo_tou({ room, actor, target, target2 }) {
    if (target.id === target2.id) {
      log(room, '摸头选到了同一个人，什么也没发生');
      return;
    }
    const a = target;
    const b = target2;
    [a.hand, b.hand] = [b.hand, a.hand];
    log(room, `${a.name} 和 ${b.name} 的手牌被交换了`);
    for (const p of [a, b]) {
      if (!p.alive) continue;
      checkShengLimit(room, p);
      if (p.alive && hasKillCondition(room, p)) {
        eliminate(room, p, '交换后符合了【害人精】的条件', actor.id);
      }
    }
  },

  s_ya_li({ room, actor, target, mult }) {
    // 收回此牌
    actor.hand.sheng.push('s_ya_li');
    actor.flags.skipNextRoundDraw = true;
    // 压力标记属于被压的人，不随出牌者变化，不会消失；叠 BUFF 时一次施加多层
    const add = Math.max(1, mult || 1);
    const count = (room.pressure[target.id] || 0) + add;
    room.pressure[target.id] = count;
    log(room, `${actor.name} 对 ${target.name} 施加 ${add} 层压力（累计第 ${count} 层）`);
    if (count >= 3) {
      room.pressure[target.id] = 0;
      log(room, `${target.name} 爆压了！`);
      for (let i = 0; i < 3; i++) if (target.alive) drawHaoxi(room, target, '爆压');
    }
  },

  s_na_wo({ room, actor, mult }) {
    const rounds = Math.max(1, mult || 1);
    actor.flags.immuneUntilRound = Math.max(actor.flags.immuneUntilRound || 0, room.round + rounds - 1);
    log(room, `${actor.name} 接下来 ${rounds} 回合免疫一切【害人精】与【好似】`);
  },

  s_hao_ren({ room, actor }) {
    room.decks.sheng.push('s_hao_ren');
    shuffle(room.decks.sheng, room.rng);
    log(room, `${actor.name} 想做一次好人，牌洗回了牌库`);
  },

  s_zu_zong({ room, actor, mult }) {
    for (let i = 0; i < 3 * mult; i++) if (actor.alive) drawHaoxi(room, actor, '祖宗发射器');
    if (!actor.alive || room.phase === 'ended') return;
    const cards = actor.hand.sheng.slice();
    actor.hand.sheng = [];
    const others = alivePlayers(room).filter((p) => p.id !== actor.id);
    if (others.length === 0) {
      actor.hand.sheng.push(...cards);
      return;
    }
    // 牌面：以其他玩家数量平均分配，余下的留给自己
    const per = Math.floor(cards.length / others.length);
    let idx = 0;
    for (const o of others) {
      for (let k = 0; k < per; k++) {
        o.hand.sheng.push(cards[idx++]);
        o.stats.shengReceived += 1;
        if (room.turnCtx) room.turnCtx.givers.push(actor.id);
      }
      if (o.alive && per > 0) checkShengLimit(room, o);
    }
    actor.hand.sheng.push(...cards.slice(idx));
    log(room, `${actor.name} 把 ${cards.length} 张【出生】分了：其他人各 ${per} 张，自己留 ${cards.length - idx} 张`);
  },

  s_xian_fa({ room, target, mult }) {
    const rounds = Math.max(1, mult || 1);
    target.flags.bindUntilRound = Math.max(target.flags.bindUntilRound || 0, room.round + rounds - 1);
    log(room, `${target.name} 被先发制人，接下来 ${rounds} 回合无法行动`);
  },

  // ── 害人精 ──
  h_ji_le({ room, actor, target }) {
    eliminate(room, target, `累计收到 ${target.stats.shengReceived} 张【出生】`, actor.id);
  },

  h_bu_xing({ room, actor, target }) {
    eliminate(room, target, `连续 ${target.stats.missedSheng} 回合没打出【出生】`, actor.id);
  },

  h_ding_zhen({ room, actor, target, action }) {
    const guess = action.guess;
    const has = target.hand.sheng.includes(guess) || target.hand.hairen.includes(guess);
    if (has) {
      eliminate(room, target, `被一眼丁真看穿了【${getCard(guess).name}】`, actor.id);
    } else {
      log(room, `${actor.name} 猜错了，${target.name} 并没有【${getCard(guess).name}】`);
      if (target.hand.sheng.length > 0) {
        const i = Math.floor(room.rng() * target.hand.sheng.length);
        const id = target.hand.sheng.splice(i, 1)[0];
        actor.hand.sheng.push(id);
        log(room, `${actor.name} 从 ${target.name} 那里拿走 1 张【出生】`);
        checkShengLimit(room, actor);
      }
    }
  },

  h_fei_qi_lai({ room, actor }) {
    const alive = alivePlayers(room);
    const max = Math.max(...alive.map((p) => p.hand.hairen.length));
    const top = alive.filter((p) => p.hand.hairen.length === max);
    if (max === 0 || top.length !== 1) {
      log(room, '并列或无人持有【害人精】，让你飞起来没有生效');
      return;
    }
    eliminate(room, top[0], `持有最多（${max} 张）【害人精】`, actor.id);
  },

  h_xiao_sheng({ room, actor }) {
    startVote(room, {
      question: '全场投票：谁是最安静的那个人？',
      required: alivePlayers(room).map((p) => p.id),
      meta: { resume: 'vote_quiet', actorId: actor.id }
    });
  },

  h_le_ji({ room, actor }) {
    startVote(room, {
      question: '全场投票：谁是最膨胀的那个人？（无视免疫）',
      required: alivePlayers(room).map((p) => p.id),
      meta: { resume: 'vote_peng', actorId: actor.id }
    });
  },

  h_ti_tian({ room, actor }) {
    const alive = alivePlayers(room);
    const max = Math.max(...alive.map((p) => p.stats.kills));
    const top = alive.filter((p) => p.stats.kills === max);
    if (max === 0 || top.length !== 1) {
      log(room, '没有唯一的"害死最多的人"，替天行道没有生效');
      return;
    }
    eliminate(room, top[0], `害死了 ${max} 个人`, actor.id);
  },

  h_bao_le({ room, actor, target, mult }) {
    eliminate(room, actor, '和你爆了（自爆）');
    for (let i = 0; i < 6 * mult; i++) {
      if (room.phase === 'ended' || !target.alive) break;
      drawHaoxi(room, target, '和你爆了');
    }
  },

  h_lian({ room, actor }) {
    const givers = Array.from(new Set(room.turnCtx ? room.turnCtx.givers : []));
    const threshold = Math.max(2, room.players.length - 2);
    if (givers.length <= threshold) {
      log(room, '塞牌的人不够多，我是给你脸了没有生效');
      return;
    }
    for (const id of givers) {
      const p = playerById(room, id);
      if (p && p.alive) eliminate(room, p, `给 ${actor.name} 塞了太多【出生】`, actor.id);
    }
  },

  h_ji_hua({ room, actor }) {
    if (!room.everEliminated) {
      log(room, '计划通：第 8 轮仍无人出局，其他人全部出局');
      for (const p of alivePlayers(room)) if (p.id !== actor.id) eliminate(room, p, '计划通', actor.id);
      return;
    }
    const dead = room.players.filter((p) => !p.alive);
    if (dead.length === 0) return;
    const p = dead[Math.floor(room.rng() * dead.length)];
    p.alive = true;
    log(room, `计划通：${p.name} 复活了`);
  },

  h_yi_qing({ room, actor }) {
    const alive = alivePlayers(room);
    const min = Math.min(...alive.map((p) => p.stats.haoxiDrawn));
    const low = alive.filter((p) => p.stats.haoxiDrawn === min);
    if (low.length !== 1) {
      log(room, '抽到【好似】最少的人并列，没有生效');
      return;
    }
    eliminate(room, low[0], `只抽到 ${min} 张【好似】`, actor.id);
  }
};

// ── 【好似】结算 ──
function resolveHaoxi(room, p, cardId) {
  switch (cardId) {
    case 'x_xiang_si':
      return eliminate(room, p, '相思了');
    case 'x_yu_yu':
      if (room.realConditions.quiet === p.id) eliminate(room, p, '是场上最安静的人（开局登记）');
      else log(room, `${p.name} 不是登记的最安静者，逃过一劫`);
      return;
    case 'x_mian_bao': {
      const idx = room.players.indexOf(p);
      let sum = 0;
      // 左右各找最近的活人
      const left = findNeighbor(room, idx, -1);
      const right = findNeighbor(room, idx, 1);
      if (left && left.id !== p.id) sum += left.hand.sheng.length;
      if (right && right.id !== p.id && (!left || right.id !== left.id)) sum += right.hand.sheng.length;
      if (sum >= 8) eliminate(room, p, `被夹在两座【出生】山之间（合计 ${sum} 张）`);
      else log(room, `两边的【出生】合计 ${sum} 张，没到 8，${p.name} 逃过一劫`);
      return;
    }
    case 'x_xian_tian': {
      const alive = alivePlayers(room);
      const min = Math.min(...alive.map((q) => q.stats.shengReceived));
      const low = alive.filter((q) => q.stats.shengReceived === min);
      if (low.length === 1 && low[0].id === p.id) eliminate(room, p, '是被塞【出生】最少的人');
      else log(room, `${p.name} 不是被塞【出生】最少的人，逃过一劫`);
      return;
    }
    case 'x_xian_ku': {
      const alive = alivePlayers(room);
      const max = Math.max(...alive.map((q) => q.stats.shengReceived));
      const top = alive.filter((q) => q.stats.shengReceived === max);
      if (top.length === 1 && top[0].id === p.id) eliminate(room, p, '是被塞【出生】最多的人');
      else log(room, `${p.name} 不是被塞【出生】最多的人，逃过一劫`);
      return;
    }
    case 'x_zheng_yi': {
      const alive = alivePlayers(room);
      const max = Math.max(...alive.map((q) => q.stats.shengPlayed));
      const top = alive.filter((q) => q.stats.shengPlayed === max);
      if (top.length === 1 && top[0].id === p.id) eliminate(room, p, '是打出【出生】最多的人');
      else log(room, `${p.name} 不是打出【出生】最多的人，逃过一劫`);
      return;
    }
    case 'x_ban_zhu': {
      const alive = alivePlayers(room);
      const min = Math.min(...alive.map((q) => q.stats.shengPlayed));
      const low = alive.filter((q) => q.stats.shengPlayed === min);
      if (low.length === 1 && low[0].id === p.id) eliminate(room, p, '是打出【出生】最少的人');
      else log(room, `${p.name} 不是打出【出生】最少的人，逃过一劫`);
      return;
    }
    case 'x_jiu_bing': {
      log(room, `${p.name} 旧病复发，手里的【害人精】对自己生效`);
      for (const id of Array.from(p.hand.hairen)) {
        if (!p.alive) break;
        const c = getCard(id);
        if (canPlayHairen(room, p, c, p)) {
          const fn = EFFECTS[id];
          if (fn) {
            const ctx = { room, actor: p, card: c, target: p, targets: [p], action: {}, mult: 1 };
            fn(ctx);
          }
        }
      }
      return;
    }
    case 'x_xiao_chou':
      room.taunt = p.id;
      log(room, `${p.name} 成了小丑：本回合所有【出生】与【害人精】只能对他生效`);
      return;
    case 'x_wan_an': {
      const now = new Date();
      const mins = now.getHours() * 60 + now.getMinutes();
      if (mins >= 18 * 60 + 30 || mins <= 5 * 60 + 30) eliminate(room, p, '晚安，玛卡巴卡（现在是晚上）');
      else log(room, `${p.name} 在白天抽到晚安玛卡巴卡，逃过一劫`);
      return;
    }
    case 'x_shen_xu':
      if (room.round >= 6) eliminate(room, p, '肾虚（第 6 轮之后）');
      else log(room, `${p.name} 还没到第 6 轮，肾暂时保住了`);
      return;
    case 'x_shou_xia':
      if (room.realConditions.young === p.id) eliminate(room, p, '是登记中年龄最小的人');
      else log(room, `${p.name} 不是登记的年龄最小者，逃过一劫`);
      return;
    case 'x_11111':
      if (room.realConditions.weak === p.id) eliminate(room, p, '是登记中体力最虚的人');
      else log(room, `${p.name} 不是登记的体力最虚者，逃过一劫`);
      return;
    case 'x_chengdu':
      if (room.realConditions.strong === p.id) eliminate(room, p, '是登记中最健壮 / 胡子最多的人');
      else log(room, `${p.name} 不是登记的最健壮者，逃过一劫`);
      return;
    case 'x_youbi':
      if (room.closedSet.includes(p.id)) eliminate(room, p, '登记为处于封闭环境');
      else log(room, `${p.name} 没有登记封闭环境，逃过一劫`);
      return;
    case 'x_bei_zuo':
      if (room.realConditions.cash === p.id) eliminate(room, p, '是登记中现金最少的人');
      else log(room, `${p.name} 不是登记的现金最少者，逃过一劫`);
      return;
    case 'x_du_bo':
      return startRps(room, p, room.defaultCont || room.cont);
    case 'x_ba_ba_er':
      return startLine(room, p, room.defaultCont || room.cont);
    case 'x_kai_men':
      if (room.yellowSet.includes(p.id)) eliminate(room, p, '符合开门扫黄条件（开局登记）');
      else log(room, `${p.name} 没有登记开门扫黄条件，逃过一劫`);
      return;
    case 'x_ti_xing':
      if (p.stats.hairenReceived + p.stats.haoxiDrawn > 3) {
        eliminate(room, p, '累计获得超过 3 张【害人精】/【好似】');
      } else {
        log(room, `${p.name} 累计获得 ${p.stats.hairenReceived + p.stats.haoxiDrawn} 张，逃过一劫`);
      }
      return;
    case 'x_qu_ni': {
      const names = [...p.hand.sheng, ...p.hand.hairen].map((id) => getCard(id).name);
      log(room, `🃏 ${p.name} 公开全部手牌：${names.join('、') || '无'}`);
      return;
    }
    case 'x_zhui_ji':
      return startCrash(room, p, room.defaultCont || room.cont);
    case 'x_hui_mie': {
      const all = alivePlayers(room).map((q) => q.name);
      for (const q of alivePlayers(room)) {
        q.alive = false;
        q.eliminatedReason = '毁灭吧赶紧的';
      }
      room.phase = 'ended';
      room.noWinner = true;
      room.winnerIds = [];
      room.pending = null;
      room.cont = null;
      log(room, `💥 【毁灭吧赶紧的】所有玩家出局：${all.join('、')}`);
      return;
    }
    default:
      log(room, `【${getCard(cardId).name}】没有实现`);
  }
}

function findNeighbor(room, idx, dir) {
  const n = room.players.length;
  for (let i = 1; i < n; i++) {
    const q = room.players[(idx + dir * i + n * 2) % n];
    if (q.alive && q.id !== room.players[idx].id) return q;
  }
  return null;
}

// ───────────────────────── 条件判断 ─────────────────────────
function hasKillCondition(room, p) {
  for (const id of p.hand.hairen) {
    const c = getCard(id);
    if (canPlayHairen(room, p, c, p)) return true;
  }
  return false;
}

function canPlayHairen(room, actor, card, target) {
  if (!target || !target.alive) return false;
  if (target.id === actor.id) return false;
  if (target.flags.noHairenFrom.includes(actor.id)) return false;
  if (target.flags.immuneRound === room.round) return false;
  switch (card.id) {
    case 'h_ji_le': return target.stats.shengReceived >= 4;
    case 'h_bu_xing': return target.stats.missedSheng >= 3;
    case 'h_ding_zhen': return target.hand.sheng.length + target.hand.hairen.length > 0;
    case 'h_bao_le': return true;
    default: return false;
  }
}

// 【我是小丑】会把需要目标的牌强行改指向小丑
function effectiveTarget(room, actor, card, target) {
  if (room.taunt && room.taunt !== actor.id && card.target !== 'none') {
    const clown = playerById(room, room.taunt);
    if (clown && clown.alive) return clown;
  }
  return target;
}

// 不需要选目标的【害人精】：条件只跟全场状态有关
function canPlayHairenNoTarget(room, actor, card) {
  switch (card.id) {
    case 'h_fei_qi_lai': {
      const alive = alivePlayers(room);
      const max = Math.max(...alive.map((p) => p.hand.hairen.length));
      const top = alive.filter((p) => p.hand.hairen.length === max);
      return max > 0 && top.length === 1;
    }
    case 'h_xiao_sheng':
    case 'h_le_ji':
      return room.round >= 3;
    case 'h_ti_tian': {
      const alive = alivePlayers(room);
      const max = Math.max(...alive.map((p) => p.stats.kills));
      const top = alive.filter((p) => p.stats.kills === max);
      return max > 0 && top.length === 1;
    }
    case 'h_lian': {
      const threshold = Math.max(2, room.players.length - 2);
      const givers = new Set(room.turnCtx ? room.turnCtx.givers : []);
      return givers.size > threshold;
    }
    case 'h_ji_hua':
      return room.round >= 8;
    case 'h_yi_qing': {
      if (room.round < 5) return false;
      const alive = alivePlayers(room);
      const min = Math.min(...alive.map((p) => p.stats.haoxiDrawn));
      const low = alive.filter((p) => p.stats.haoxiDrawn === min);
      return low.length === 1;
    }
    default: return false;
  }
}

// ───────────────────────── 给客户端的视图 ─────────────────────────
function myHand(room, p) {
  return {
    sheng: p.hand.sheng.map((id) => viewCard(room, id, isPlayable(room, p, id))),
    hairen: p.hand.hairen.map((id) => viewCard(room, id, isPlayable(room, p, id)))
  };
}

function viewCard(room, id, playable) {
  const c = publicCard(id);
  if (room.demo && c.deck === 'hairen') c.text = '测试中，暂时无效果';
  return { ...c, playable };
}

function isPlayable(room, p, cardId) {
  const c = getCard(cardId);
  if (room.phase !== 'act' || room.pending) return false;
  if (!p.alive || current(room).id !== p.id) return false;
  if (c.deck === 'haoxi') return false;
  if (c.responseOnly) return false;
  if (c.id === 's_na_wo' && !room.opening) return false;
  if (c.id === 's_xian_fa') return playersActingAfter(room, p).length > 0;
  if (c.deck === 'hairen') {
    if (room.demo) return alivePlayers(room).length > 1;
    if (c.target === 'none') return canPlayHairenNoTarget(room, p, c);
    return alivePlayers(room).some((t) => canPlayHairen(room, p, c, effectiveTarget(room, p, c, t)));
  }
  return true;
}

function state(room, playerId) {
  const me = playerById(room, playerId);
  const rev = room.reveal;
  const myResponses = rev && rev.stage === 'window' && me && me.id !== rev.actorId
    ? me.hand.sheng
      .map((id) => getCard(id))
      .filter((c) => canRespondWith(room, me, c))
      .map((c) => publicCard(c.id))
    : [];
  return {
    code: room.code,
    hostId: room.hostId,
    demo: room.demo,
    demoEnd: room.demoEnd,
    settings: room.settings,
    phase: room.phase,
    round: room.round,
    turn: room.turn,
    turnDeadline: room.turnDeadline || 0,
    turnMs: room.turnMs,
    turnPos: room.turnPos,
    order: room.order,
    turnName: room.players[room.turn] ? room.players[room.turn].name : null,
    isMyTurn: !!(me && room.players[room.turn] && room.players[room.turn].id === me.id),
    opening: room.opening,
    canOpeningPlay: !!(me && room.opening && me.alive && room.players[room.turn]
      && room.players[room.turn].id !== me.id && me.hand.sheng.includes('s_na_wo')),
    winnerIds: room.winnerIds,
    noWinner: room.noWinner,
    decks: {
      sheng: room.decks.sheng.length,
      hairen: room.decks.hairen.length,
      haoxi: room.decks.haoxi.length
    },
    pending: room.pending ? {
      id: room.pending.id,
      type: room.pending.type,
      question: room.pending.question,
      options: room.pending.options,
      required: room.pending.required,
      answered: Object.keys(room.pending.answers),
      canAnswer: !!(me && room.pending.required.includes(me.id) && !Object.prototype.hasOwnProperty.call(room.pending.answers, me.id)),
      canInterrupt: !!(me && room.pending.type === 'story' && me.alive && me.id !== room.pending.meta.targetId),
      story: room.pending.meta.story || null,
      deadline: room.pending.meta.deadline || null,
      closed: room.pending.closed || [],
      hasVoted: !!(me && Object.prototype.hasOwnProperty.call(room.pending.answers, me.id)),
      canVote: !!(me && room.pending.type === 'review' && room.pending.required.includes(me.id)
        && !Object.prototype.hasOwnProperty.call(room.pending.answers, me.id)),
      canClose: !!(me && room.pending.type === 'review' && room.pending.required.includes(me.id)
        && !(room.pending.closed || []).includes(me.id)),
      reviewYes: room.pending.type === 'review'
        ? Object.values(room.pending.answers).filter((v) => v === 'yes').length : 0,
      reviewNo: room.pending.type === 'review'
        ? Object.values(room.pending.answers).filter((v) => v === 'no').length : 0,
      minChars: room.pending.meta.minChars || 0,
      storyVotes: room.pending.meta.votes ? room.pending.meta.votes.length : 0,
      storyNeedVotes: room.pending.type === 'story' ? storyNeedVotes(room, room.pending) : 0,
      storyElapsed: room.pending.meta.createdAt ? Date.now() - room.pending.meta.createdAt : 0,
      storyStartedAt: room.pending.meta.createdAt || null,
      canVoteInterrupt: !!(me && room.pending.type === 'story' && me.alive
        && me.id !== room.pending.meta.targetId
        && room.pending.meta.createdAt
        && Date.now() - room.pending.meta.createdAt >= 120000
        && !(room.pending.meta.votes || []).includes(me.id)),
      meta: {
        targetId: room.pending.meta.targetId || null,
        victimId: room.pending.meta.victimId || null,
        mask: room.pending.meta.mask || null,
        text: room.pending.meta.text || null,
        deadline: room.pending.meta.deadline || null
      }
    } : null,
    myResponses,
    reveal: rev ? {
      id: rev.id,
      stage: rev.stage,
      actorId: rev.actorId,
      actorName: playerById(room, rev.actorId) ? playerById(room, rev.actorId).name : '',
      targetNames: rev.targetIds.map((id) => (playerById(room, id) || {}).name).filter(Boolean),
      targetIds: rev.targetIds,
      isCounter: rev.kind === 'objection',
      rootActorName: playerById(room, rootReveal(rev).actorId)
        ? playerById(room, rootReveal(rev).actorId).name : '',
      objectionTargets: objectionEligible(room, rootReveal(rev)).map((x) => ({ id: x.id, name: x.name })),
      deck: getCard(rev.cardId).deck,
      cardId: rev.stage === 'window' ? rev.cardId : null,
      cardName: rev.stage === 'window' ? getCard(rev.cardId).name : null,
      endsAt: rev.endsAt || null,
      responseMs: rev.responseMs,
      passed: rev.passed,
      isActor: !!(me && me.id === rev.actorId),
      canPass: !!(me && me.alive && me.id !== rev.actorId
        && rev.stage === 'window' && !rev.passed.includes(me.id)),
      canRespond: myResponses.length > 0
    } : null,
    setup: room.setup ? {
      conditions: RW_CONDITIONS.map((c) => ({ id: c.id, label: c.label, self: !!c.self })),
      players: room.players.filter((p) => p.alive).map((p) => ({ id: p.id, name: p.name })),
      canAnswer: !!(me && !me.isBot && me.alive && !room.setup.answers[me.id]),
      answered: room.players.filter((p) => !p.isBot && p.alive && room.setup.answers[p.id]).length,
      total: room.players.filter((p) => !p.isBot && p.alive).length,
      deadline: room.setup.deadline
    } : null,
    tableCards: room.tableCards.map((tc) => ({
      uid: tc.uid, cardId: tc.cardId, name: getCard(tc.cardId).name,
      actorId: tc.actorId, targetId: tc.targetId, persistent: tc.persistent,
      x: tc.x, y: tc.y, rotate: tc.rotate
    })),
    lastEffect: room.lastEffect,
    haoxiFeed: room.haoxiFeed.slice(-6).map((e) => ({
      id: e.id,
      cardId: e.cardId,
      name: getCard(e.cardId).name,
      text: getCard(e.cardId).text,
      victimId: e.victimId,
      victimName: playerById(room, e.victimId) ? playerById(room, e.victimId).name : '',
      ts: e.ts
    })),
    players: room.players.map((p) => ({
      id: p.id, name: p.name, seat: p.seat, alive: p.alive,
      isBot: !!p.isBot,
      handCount: p.hand.sheng.length + p.hand.hairen.length,
      shengCount: p.hand.sheng.length,
      hairenCount: p.hand.hairen.length,
      shengPlayed: p.stats.shengPlayed,
      kills: p.stats.kills,
      skipped: p.flags.skipTurns > 0,
      pressure: room.pressure[p.id] || 0,
      skipNextRoundDraw: !!p.flags.skipNextRoundDraw,
      shrink: p.flags.shrink && room.round <= p.flags.shrink.until
        ? { stacks: p.flags.shrink.stacks, until: p.flags.shrink.until }
        : null,
      conditions: RW_CONDITIONS
        .filter((c) => (c.self
          ? (c.id === 'closed' ? room.closedSet : room.yellowSet).includes(p.id)
          : room.realConditions[c.id] === p.id))
        .map((c) => c.label.replace(/（.*$/, '')),
      connected: p.connected !== false
    })),
    me: me ? { id: me.id, name: me.name, alive: me.alive, hand: myHand(room, me) } : null,
    log: room.log.filter((l) => !l.forId || (me && l.forId === me.id)).slice(-60)
  };
}

module.exports = {
  createRoom, join, addBot, leave, start, act, state, tick, forcePass, endGame,
  revealFace, resolveReveal, passResponse,
  GameError, alivePlayers, playerById, current,
  canPlayHairen, canPlayHairenNoTarget, effectiveTarget, playersActingAfter,
  SHENG_LIMIT, MAX_PLAYERS
};
