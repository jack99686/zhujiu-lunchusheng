'use strict';
// 人机：只做“合法且随机”的决定，不追求聪明，够把牌局跑起来。
const engine = require('./engine.js');
const { getCard, CARDS } = require('./cards.js');

const ALL_IDS = CARDS.map((c) => c.id);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function canTarget(room, actor, card, target) {
  if (card.id === 's_xian_fa') {
    return engine.playersActingAfter(room, actor).some((p) => p.id === target.id);
  }
  if (card.deck !== 'hairen') return true;
  if (room.demo) return true;
  const t = engine.effectiveTarget(room, actor, card, target);
  return engine.canPlayHairen(room, actor, card, t);
}

function chooseMove(room, p) {
  const st = engine.state(room, p.id);
  const hand = [...st.me.hand.sheng, ...st.me.hand.hairen].filter((c) => c.playable);
  const others = engine.alivePlayers(room).filter((x) => x.id !== p.id);
  if (!hand.length || !others.length) return { type: 'pass' };

  for (const view of shuffle(hand)) {
    const card = getCard(view.id);
    const action = { type: 'play', cardId: card.id };

    if (card.target === 'one' || card.target === 'card') {
      const ok = others.filter((t) => canTarget(room, p, card, t));
      if (!ok.length) continue;
      action.targetId = pick(ok).id;
    }
    if (card.target === 'two') {
      if (others.length < 2) continue;
      action.targetId = pick(others).id;
      action.target2Id = pick(others.filter((t) => t.id !== action.targetId)).id;
    }
    if (card.id === 'h_ding_zhen') action.guess = pick(ALL_IDS);
    if (card.id === 's_xiang_yao') action.choice = Math.random() < 0.5 ? 'sheng' : 'hairen';
    return action;
  }
  return { type: 'pass' };
}

function choosePending(room, p) {
  const pend = room.pending;
  if (!pend) return null;
  if (['rps-setup', 'rps-pick', 'custom-write', 'custom-judge', 'line-write', 'line-guess'].includes(pend.type)) {
    const others = engine.alivePlayers(room).filter((q) => q.id !== p.id);
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    if (pend.type === 'rps-setup' && others.length) {
      return {
        type: 'rps-setup',
        targetId: pick(others).id,
        bet: pick(['win', 'lose', 'draw']),
        gesture: pick(['rock', 'scissors', 'paper'])
      };
    }
    if (pend.type === 'rps-pick') {
      return { type: 'rps-pick', gesture: pick(['rock', 'scissors', 'paper']) };
    }
    if (pend.type === 'custom-write' && others.length) {
      return { type: 'custom-write', text: '我赌这一局我能赢', refereeId: pick(others).id };
    }
    if (pend.type === 'custom-judge') {
      return { type: 'custom-judge', value: Math.random() < 0.5 ? 'win' : 'lose' };
    }
    if (pend.type === 'line-write') {
      return { type: 'line-write', full: '测试名句在这里', blank: '名句' };
    }
    if (pend.type === 'line-guess') {
      return { type: 'line-guess', pass: true };
    }
    if (pend.type === 'crash-number') {
      return { type: 'crash-number', value: 5 };
    }
    return null;
  }
  if (pend.type === 'review') {
    const st = engine.state(room, p.id);
    if (st.pending && st.pending.canVote) {
      return { type: 'review-vote', pendingId: pend.id, value: Math.random() < 0.5 ? 'yes' : 'no' };
    }
    if (st.pending && st.pending.canClose) {
      return { type: 'review-close', pendingId: pend.id };
    }
    return null;
  }
  if (pend.type === 'story') {
    return {
      type: 'story',
      pendingId: pend.id,
      text: '很久很久以前，有一个人机在山里开了一家牌馆，专门收留输光了出生牌的路人，后来他们都成了传说。'
    };
  }
  if (pend.type === 'ask') {
    return { type: 'answer', pendingId: pend.id, value: Math.random() < 0.5 ? 'yes' : 'no' };
  }
  const others = engine.alivePlayers(room).filter((x) => x.id !== p.id);
  if (!others.length) return null;
  return { type: 'vote', pendingId: pend.id, targetId: pick(others).id };
}

// 返回 true 表示这一步做了动作
function step(room) {
  if (room.phase === 'ended') return false;
  if (room.pending) {
    const pend = room.pending;
    const bot = pend.required
      .map((id) => engine.playerById(room, id))
      .find((p) => {
        if (!p || !p.isBot) return false;
        if (pend.type === 'review') {
          return !Object.prototype.hasOwnProperty.call(pend.answers, p.id)
            || !(pend.closed || []).includes(p.id);
        }
        return !Object.prototype.hasOwnProperty.call(pend.answers, p.id);
      });
    if (!bot) return false;
    const action = choosePending(room, bot);
    if (!action) return false;
    engine.act(room, bot.id, action);
    return true;
  }
  if (room.phase !== 'act') return false;
  const cur = engine.current(room);
  if (!cur || !cur.isBot || !cur.alive) return false;
  try {
    engine.act(room, cur.id, chooseMove(room, cur));
  } catch (err) {
    // 兜底：选牌不合法就直接认命
    engine.act(room, cur.id, { type: 'pass' });
  }
  return true;
}

// 反制窗口：从手牌里挑一张能用的反制牌
function chooseResponse(room, p) {
  const st = engine.state(room, p.id);
  if (!st.reveal || st.reveal.stage !== 'window') return null;
  const opts = st.myResponses || [];
  if (!opts.length) return null;
  const card = pick(opts);
  if (card.id === 's_objection') {
    const targets = st.reveal.objectionTargets || [];
    if (!targets.length) return null;
    return { type: 'respond', cardId: card.id, targetId: pick(targets).id };
  }
  return { type: 'respond', cardId: card.id };
}

module.exports = { step, chooseResponse };
