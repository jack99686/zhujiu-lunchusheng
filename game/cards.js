'use strict';
// 牌库数据。count 是"这一副牌里印几张"，原案没写，先按 4~8 人局的节奏估的。
// target: none 无目标 / one 选一名玩家 / two 选两名玩家 / card 猜一张牌
// 效果逻辑在 engine.js 的 EFFECTS 里，按 id 分派。

const CARDS = [
  // ───────────────────────── 【出生】 ─────────────────────────
  {
    id: 's_xing_shan', deck: 'sheng', name: '我来助你！', count: 3, target: 'one',
    text: '立即抽一张【好似】给一个人（所有人可见）。'
  },
  {
    id: 's_tiao_zhan', deck: 'sheng', name: '挑战失败', count: 3, target: 'one',
    text: '使目标的名字与头像缩小，持续 2 回合，可叠加效果与持续时间。'
  },
  {
    id: 's_ye_shi', deck: 'sheng', name: '野史就是要野', count: 1, target: 'one',
    text: '目标须编一个不少于 30 字的故事；写完后全场评审，不认可多于认可则抽 3 张【好似】。'
  },
  {
    id: 's_da_tang', deck: 'sheng', name: '大唐盛世', count: 2, target: 'none',
    text: '所有人抽 1 张【出生】与 1 张【害人精】。'
  },
  {
    id: 's_yuan_zi_dan', deck: 'sheng', name: '原子弹！', count: 1, target: 'none',
    text: '将所有人持有的【出生】洗回牌库。'
  },
  {
    id: 's_xiao_chou', deck: 'sheng', name: '你个小丑', count: 3, target: 'none', responseOnly: true,
    text: '在他人打出【出生】时使用：该【出生】立刻作废，然后双方各抽 1 张【害人精】。'
  },
  {
    id: 's_objection', deck: 'sheng', name: 'objection！', count: 3, target: 'one', responseOnly: true,
    text: '反对一名对自己打出的【出生】或【害人精】，随机转移给另一名玩家（不能是出牌者或你自己）。'
  },
  {
    id: 's_ni_hao_sao', deck: 'sheng', name: '你好骚啊', count: 3, target: 'none', responseOnly: true,
    text: '在他人打出【出生】时使用：将该【出生】反弹给使用者。'
  },
  {
    id: 's_die_buff', deck: 'sheng', name: '叠个BUFF', count: 2, target: 'none',
    text: '使你的下一张可增幅的【出生】效果翻倍；可以叠加（2 倍→4 倍→8 倍）；不可增幅的牌不会消耗它。'
  },
  {
    id: 's_ni_shi', deck: 'sheng', name: '你是出生吗？', count: 4, target: 'none',
    text: '立即抽 1 张【害人精】。'
  },
  {
    id: 's_ha_qi', deck: 'sheng', name: '哈基人哈气了', count: 2, target: 'one',
    text: '对方因为恐惧而永久无法对你使用【害人精】。'
  },
  {
    id: 's_xiang_yao', deck: 'sheng', name: '我看你是想要了', count: 2, target: 'one',
    text: '为目标抽 1 张【出生】或 1 张【害人精】（由你选择），其达到【害人精】条件时立即出局。'
  },
  {
    id: 's_mo_tou', deck: 'sheng', name: '摸头', count: 2, target: 'two',
    text: '使双方【出生】与【害人精】交换（交换后若符合【害人精】条件立即出局）。'
  },
  {
    id: 's_ya_li', deck: 'sheng', name: '压力你！', count: 1, target: 'one',
    text: '嘲讽一名玩家后收回此牌；对同一人连续 3 次，使其立即抽 3 张【好似】。'
  },
  {
    id: 's_na_wo', deck: 'sheng', name: '你能把我怎么办呀~', count: 2, target: 'none',
    text: '该回合免疫一切【害人精】与【好似】（只可在每轮第一名玩家行动时使用）。'
  },
  {
    id: 's_hao_ren', deck: 'sheng', name: '我想做个好人', count: 5, target: 'none',
    text: '此牌无效，打出后洗回牌库。'
  },
  {
    id: 's_zu_zong', deck: 'sheng', name: '祖宗发射器', count: 2, target: 'none',
    text: '抽 3 张【好似】，若未出局则将自己的【出生】均匀地分配给在场所有人（包括你本人）。'
  },
  {
    id: 's_xian_fa', deck: 'sheng', name: '先发制人', count: 3, target: 'one',
    text: '束缚一名在你之后行动的玩家，使其下个回合无法行动（若你是最后一个行动，则只能施加于第一个行动的人）。'
  },

  // ──────────────────────── 【害人精】 ────────────────────────
  {
    id: 'h_ji_le', deck: 'hairen', name: '急了急了~', count: 3, target: 'one',
    text: '使累计收到 4 张及以上【出生】的目标出局。'
  },
  {
    id: 'h_bu_xing', deck: 'hairen', name: '不是，老弟你不行啊', count: 3, target: 'one',
    text: '使累计 3 回合未打出【出生】的目标出局。'
  },
  {
    id: 'h_ding_zhen', deck: 'hairen', name: '一眼丁真', count: 3, target: 'card',
    text: '猜测一人的 1 张【出生】或【害人精】：猜中其出局，猜错你获得对方 1 张【出生】。'
  },
  {
    id: 'h_fei_qi_lai', deck: 'hairen', name: '让你飞起来！', count: 2, target: 'none',
    text: '使持有【害人精】最多的人出局（并列最多则无法生效）。'
  },
  {
    id: 'h_xiao_sheng', deck: 'hairen', name: '这么小声还想开军舰？！', count: 2, target: 'none',
    text: '第 3 轮后可使用：全场投票，使最安静的那个人出局。'
  },
  {
    id: 'h_le_ji', deck: 'hairen', name: '乐极生悲', count: 2, target: 'none',
    text: '第 3 轮后可使用：全场投票，使最膨胀的那个人出局（无视免疫）。'
  },
  {
    id: 'h_ti_tian', deck: 'hairen', name: '这叫替天行道！', count: 2, target: 'none',
    text: '使害死人最多的那个人出局（并列最多则无法生效）。'
  },
  {
    id: 'h_bao_le', deck: 'hairen', name: '和你爆了！', count: 2, target: 'one',
    text: '立即自爆，然后目标抽 6 张【好似】。'
  },
  {
    id: 'h_lian', deck: 'hairen', name: '我是给你脸了！', count: 2, target: 'none',
    text: '一回合被塞了超过玩家总数-2（最小为 2）的【出生】时可使用：使每一个给你【出生】的人出局。'
  },
  {
    id: 'h_ji_hua', deck: 'hairen', name: '计划通', count: 1, target: 'none',
    text: '第 8 轮若还没有任何人出局：使所有除你之外的人出局；否则改为使一名出局的人复活。'
  },
  {
    id: 'h_yi_qing', deck: 'hairen', name: '你真的活过那年疫情吗？', count: 2, target: 'none',
    text: '第 5 轮后可使用：使一名抽到【好似】最少的人出局（并列则无法生效）。'
  },

  // ───────────────────────── 【好似】 ─────────────────────────
  {
    id: 'x_xiang_si', deck: 'haoxi', name: '相思了', count: 2, target: 'none',
    text: '立即出局。'
  },
  {
    id: 'x_yu_yu', deck: 'haoxi', name: '我有玉玉症', count: 1, target: 'none',
    text: '如果你是场上最安静的那个人则出局（全场投票）。'
  },
  {
    id: 'x_mian_bao', deck: 'haoxi', name: '两面包夹芝士', count: 2, target: 'none',
    text: '若你两边在场玩家的【出生】总和 ≥ 8 则你立即出局。'
  },
  {
    id: 'x_xian_tian', deck: 'haoxi', name: '先甜后苦', count: 1, target: 'none',
    text: '如果你是被塞【出生】最少的人则出局。'
  },
  {
    id: 'x_xian_ku', deck: 'haoxi', name: '先苦以后也是苦', count: 1, target: 'none',
    text: '如果你是被塞【出生】最多的人则出局。'
  },
  {
    id: 'x_zheng_yi', deck: 'haoxi', name: '正义执行', count: 2, target: 'none',
    text: '如果你是打出【出生】最多的人则出局。'
  },
  {
    id: 'x_ban_zhu', deck: 'haoxi', name: '扮猪吃饲料', count: 2, target: 'none',
    text: '若你是场上打出【出生】最少的那个人则出局。'
  },
  {
    id: 'x_jiu_bing', deck: 'haoxi', name: '此乃旧病复发也', count: 2, target: 'none',
    text: '立即对自己触发所有自己的【害人精】（不消耗）。'
  },
  {
    id: 'x_xiao_chou', deck: 'haoxi', name: '我是小丑', count: 2, target: 'none',
    text: '这回合所有的【出生】与【害人精】只能对你生效。'
  },
  {
    id: 'x_wan_an', deck: 'haoxi', name: '晚安，玛卡巴卡', count: 1, target: 'none',
    text: '若此时游戏时间为晚上（18:30 到第二天 5:30）则出局。'
  },
  {
    id: 'x_shen_xu', deck: 'haoxi', name: '肾虚', count: 2, target: 'none',
    text: '第 6 轮后摸到此牌立即出局。'
  },
  {
    id: 'x_hui_mie', deck: 'haoxi', name: '毁灭吧赶紧的', count: 1, target: 'none',
    text: '所有玩家立即出局。'
  },
  {
    id: 'x_shou_xia', deck: 'haoxi', name: '手下留情喵~', count: 0, benched: true, target: 'none',
    text: '若你是年龄最小的人则出局（全场投票）。'
  },
  {
    id: 'x_bei_zuo', deck: 'haoxi', name: '被做局了', count: 1, target: 'none',
    text: '如果你所持现金最少则出局（开局现实条件登记）。'
  },
  {
    id: 'x_du_bo', deck: 'haoxi', name: '赌博默示录', count: 2, target: 'none',
    text: '和一名玩家赌一局：猜拳并押自己赢/输/平，没押中则出局；也可自定义赌局并指定裁判。'
  },
  {
    id: 'x_ba_ba_er', deck: 'haoxi', name: '巴巴尔你个___', count: 2, target: 'none',
    text: '写一句名句并消去一部分；60 秒内有人答出被消去的部分则你出局，没人答出则存活。'
  },
  {
    id: 'x_kai_men', deck: 'haoxi', name: '开门扫黄！', count: 1, target: 'none',
    text: '若你符合“开门扫黄”的现实条件则出局（开局登记，可多人或无人）。'
  },
  {
    id: 'x_ti_xing', deck: 'haoxi', name: '这倒提醒我了', count: 1, target: 'none',
    text: '若你累计获得超过 3 张【害人精】或【好似】则出局（此牌计入累计）。'
  },
  {
    id: 'x_qu_ni', deck: 'haoxi', name: '去你M的！！！', count: 2, target: 'none',
    text: '立即向所有人公开你的全部手牌。'
  },
  {
    id: 'x_zhui_ji', deck: 'haoxi', name: '孩子们我坠机了', count: 2, target: 'none',
    text: '若你持有的物件总数为 2、4 或 24 则出局（60 秒内自报）。'
  },
  {
    id: 'x_11111', deck: 'haoxi', name: '11111 5！', count: 2, target: 'none',
    text: '如果你是场上体力最虚的人则出局（全场投票）。'
  },
  {
    id: 'x_chengdu', deck: 'haoxi', name: '成都必吃榜', count: 1, target: 'none',
    text: '如果你是场上最健壮或留胡子最多的人则出局（全场投票）。'
  },
  {
    id: 'x_youbi', deck: 'haoxi', name: '幽闭恐惧症', count: 1, target: 'none',
    text: '若游戏场地位于较为封闭的场景则你出局（本人确认）。'
  }
];

const BY_ID = new Map(CARDS.map((c) => [c.id, c]));

function getCard(id) {
  const c = BY_ID.get(id);
  if (!c) throw new Error('未知卡牌: ' + id);
  return c;
}

function deckCards(deck) {
  return CARDS.filter((c) => c.deck === deck);
}

function buildDeck(deck, factor = 1) {
  const out = [];
  for (const c of deckCards(deck)) {
    if (c.benched) continue; // 等待响应系统上线的牌
    const copies = Math.max(1, Math.round(c.count * factor));
    for (let i = 0; i < copies; i++) out.push(c.id);
  }
  return out;
}

function publicCard(id) {
  const c = getCard(id);
  return {
    id: c.id, deck: c.deck, name: c.name, text: c.text, target: c.target,
    responseOnly: !!c.responseOnly
  };
}

module.exports = { CARDS, BY_ID, getCard, deckCards, buildDeck, publicCard };



