/* ============================================================================
 *  ZONO GAMES BOT — Telegram + Firestore + FCM Web Push
 *  Version 2.1
 * ============================================================================ */

const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const admin = require('firebase-admin');

/* ---------- Crash guards ---------- */
process.on('unhandledRejection', (err) => console.error('[UNHANDLED]', err));
process.on('uncaughtException',  (err) => console.error('[UNCAUGHT]',  err));

/* ---------- Env validation ---------- */
const REQUIRED = ['BOT_TOKEN', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_CLIENT_EMAIL'];
for (const k of REQUIRED) {
  if (!process.env[k]) { console.error(`❌ Missing env: ${k}`); process.exit(1); }
}

/* ---------- Firebase Admin ---------- */
admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   process.env.FIREBASE_PROJECT_ID || 'zonoco',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  }),
});
const db  = admin.firestore();
const fcm = admin.messaging();
const FieldValue = admin.firestore.FieldValue;
const Timestamp  = admin.firestore.Timestamp;

/* ---------- Config ---------- */
const token         = process.env.BOT_TOKEN;
const SITE          = process.env.SITE || 'https://zono.onrender.com';
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const ADMIN_IDS     = (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean).map(Number);
const WEBHOOK_URL   = process.env.WEBHOOK_URL || '';
const PORT          = process.env.PORT || 3000;
const BOT_USERNAME  = process.env.BOT_USERNAME || 'zono_games_bot';

/* ---------- Telegram ---------- */
const bot = WEBHOOK_URL
  ? new TelegramBot(token, { webHook: { port: PORT } })
  : new TelegramBot(token, { polling: { interval: 800 } });

if (WEBHOOK_URL) {
  bot.setWebHook(`${WEBHOOK_URL}/bot${token}`).catch(e => console.error('setWebHook:', e));
} else {
  bot.on('polling_error', (e) => console.error('polling_error:', e.code, e.message));
}
bot.on('webhook_error', (e) => console.error('webhook_error:', e.code, e.message));

/* ---------- Express + rate limiting ---------- */
const app = express();
app.use(express.json({ limit: '64kb' }));

const rateBuckets = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 10_000;
  const max = 5;
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > windowMs) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > max) return res.status(429).json({ error: 'rate_limited' });
  next();
}

function checkSecret(req, res) {
  if (!SHARED_SECRET) {
    if (process.env.NODE_ENV === 'production') {
      res.status(500).json({ error: 'server_misconfigured_no_secret' });
      return false;
    }
    console.warn('⚠️  SHARED_SECRET not set — API unprotected (dev only)');
    return true;
  }
  if (req.headers['x-shared-secret'] !== SHARED_SECRET) {
    res.status(403).json({ error: 'forbidden' });
    return false;
  }
  return true;
}

/* ---------- Firestore helpers ---------- */
const tgKey = (id) => 'tg_' + id;

async function findUser(idOrUid) {
  if (idOrUid === null || idOrUid === undefined) return null;
  const raw = String(idOrUid);

  if (raw.startsWith('tg_')) {
    const s = await db.collection('users').doc(raw).get();
    if (s.exists) return { id: s.id, ...s.data() };
    return findByTelegramId(raw.replace('tg_', ''));
  }
  if (/^\d+$/.test(raw)) {
    const s = await db.collection('users').doc('tg_' + raw).get();
    if (s.exists) return { id: s.id, ...s.data() };
    return findByTelegramId(raw);
  }
  const s = await db.collection('users').doc(raw).get();
  if (s.exists) return { id: s.id, ...s.data() };
  const q = await db.collection('users').where('uid', '==', raw).limit(1).get();
  if (!q.empty) return { id: q.docs[0].id, ...q.docs[0].data() };
  return null;
}

async function findByTelegramId(telegramId) {
  const q = await db.collection('users')
    .where('telegramId', '==', Number(telegramId))
    .limit(1).get();
  if (!q.empty) return { id: q.docs[0].id, ...q.docs[0].data() };
  return null;
}

async function saveTelegramUser(telegramId, data) {
  const id = tgKey(telegramId);
  await db.collection('users').doc(id).set(
    { ...data, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
}

async function isRegistered(telegramId) {
  const u = await findUser(telegramId);
  return !!(u && u.registered);
}

function needRegister(chatId) {
  bot.sendMessage(chatId,
    '👋 You are not signed in yet.\n\nSend /start to create your Zono account first.',
    { reply_markup: { inline_keyboard: [[{ text: '✅ Create account', callback_data: 'do_start' }]] } });
}

/* ---------- Rank math ---------- */
const RANKS = [
  { id:'bronze',   name:'Bronze',    min:0,    next:500,  icon:'🥉' },
  { id:'silver',   name:'Silver',    min:500,  next:1500, icon:'🥈' },
  { id:'gold',     name:'Gold',      min:1500, next:3500, icon:'🥇' },
  { id:'platinum', name:'Platinum',  min:3500, next:7000, icon:'💠' },
  { id:'diamond',  name:'Diamond',   min:7000, next:15000,icon:'💎' },
  { id:'legend',   name:'Legend',    min:15000,next:999999,icon:'👑' },
];
function rankFor(xp) {
  const x = xp || 0;
  for (let i = RANKS.length - 1; i >= 0; i--) if (x >= RANKS[i].min) return RANKS[i];
  return RANKS[0];
}
function nextRank(xp) {
  const r = rankFor(xp || 0);
  const i = RANKS.indexOf(r);
  return RANKS[i + 1] || null;
}

/* ---------- Formatting ---------- */
function fmt(n) { return Number(n || 0).toLocaleString(); }
function bar(pct, len = 12) {
  const filled = Math.round(pct * len);
  return '█'.repeat(filled) + '░'.repeat(len - filled);
}

/* ---------- Leaderboard ---------- */
async function leaderboard(limitN = 10) {
  const snap = await db.collection('users').orderBy('xp', 'desc').limit(limitN).get();
  const rows = [];
  snap.forEach(d => {
    const u = d.data() || {};
    if (!u.registered || (u.xp || 0) <= 0) return;
    rows.push({ name: u.displayName || u.name || 'Player', xp: u.xp || 0, wins: u.wins || 0 });
  });
  if (!rows.length) return null;
  return rows;
}

function leaderboardText(rows) {
  let t = '🏆 *Zono Leaderboard*\n\n';
  rows.forEach((r, i) => {
    const m = ['🥇','🥈','🥉'][i] || `${i + 1}.`;
    t += `${m} *${r.name}* — ${fmt(r.xp)} XP · ${r.wins} wins\n`;
  });
  return t;
}

/* ---------- FCM web push helper ---------- */
async function sendPushToUser(uid, title, body, url = SITE) {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) return false;
    const u = snap.data();
    const token = u.fcmToken;
    if (!token) return false;
    if (u.notifications === false) return false;

    await fcm.send({
      token,
      notification: { title, body, icon: '/icon-192.png' },
      data: { url, click_action: url },
      webpush: {
        fcmOptions: { link: url },
        notification: {
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          vibrate: [100, 50, 100],
        },
      },
    });
    return true;
  } catch (e) {
    // Token may be stale — clean it up
    if (e.code === 'messaging/registration-token-not-registered' ||
        e.code === 'messaging/invalid-registration-token') {
      await db.collection('users').doc(uid).update({
        fcmToken: FieldValue.delete(),
      }).catch(() => {});
    } else {
      console.warn('sendPushToUser:', e.message);
    }
    return false;
  }
}

/* ============================================================================
 *  HTTP API (website → bot)
 * ============================================================================ */

app.get('/healthz', async (req, res) => {
  try {
    const countSnap = await db.collection('users').count().get();
    res.json({
      ok: true,
      uptime: Math.floor(process.uptime()),
      users: countSnap.data().count,
      mode: WEBHOOK_URL ? 'webhook' : 'polling',
      push: 'fcm',
      ts: Date.now(),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* -------- GET /api/get-user/:id -------- */
app.get('/api/get-user/:id', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  try {
    const u = await findUser(req.params.id);
    if (!u) return res.json({ exists: false });
    res.json({
      exists: true,
      user: {
        name: u.displayName || u.name || 'Player',
        xp: u.xp || 0, wins: u.wins || 0,
        kills: u.kills || 0, gamesPlayed: u.gamesPlayed || 0,
        rank: rankFor(u.xp).name,
        registered: !!u.registered,
        hasFcm: !!u.fcmToken,
      },
    });
  } catch (e) { console.error('get-user', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/register -------- */
app.post('/api/register', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { userId, name } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId required' });
  try {
    const telegramId = String(userId).startsWith('tg_') ? String(userId).replace('tg_', '') : String(userId);
    const numeric = /^\d+$/.test(telegramId) ? Number(telegramId) : null;
    if (!numeric) return res.status(400).json({ error: 'userId must be telegram id' });

    const existing = await findUser(telegramId);
    if (existing && existing.registered) {
      return res.json({ success: true, exists: true, user: { name: existing.displayName || existing.name, xp: existing.xp || 0, wins: existing.wins || 0 } });
    }
    await saveTelegramUser(telegramId, {
      telegramId: numeric, uid: tgKey(telegramId),
      displayName: name || 'Player', name: name || 'Player',
      xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0,
      registered: true, online: true,
      notifications: true,
      lastSeen: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true, exists: false, user: { name: name || 'Player', xp: 0, wins: 0 } });
  } catch (e) { console.error('register', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/add-points -------- */
app.post('/api/add-points', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, points = 0, kills = 0, wins = 0, game } = req.body || {};
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  try {
    const u = await findUser(telegramId);
    if (!u) return res.json({ error: 'not_registered' });

    const oldXp = u.xp || 0;
    const oldRank = rankFor(oldXp);
    const newXp = oldXp + (Number(points) || 0);
    const newRank = rankFor(newXp);

    const winBonus = wins || ((game === 'warmode' || game === 'tictactoe') ? 1 : 0);

    await db.collection('users').doc(u.id).set({
      xp:          FieldValue.increment(Number(points) || 0),
      wins:        FieldValue.increment(Number(winBonus) || 0),
      kills:       FieldValue.increment(Number(kills) || 0),
      gamesPlayed: FieldValue.increment(1),
      lastGame:    game || null,
      updatedAt:   FieldValue.serverTimestamp(),
    }, { merge: true });

    /* --- Rank-up notification: Telegram + FCM --- */
    if (newRank.id !== oldRank.id) {
      const title = `🎉 Rank up: ${newRank.name}`;
      const msg   = `You reached ${newRank.name} with ${fmt(newXp)} XP!`;

      if (u.telegramId) {
        bot.sendMessage(u.telegramId,
          `🎉 *Rank up!* You reached *${newRank.name}* ${newRank.icon}\n` +
          `You now have ${fmt(newXp)} XP.`,
          { parse_mode: 'Markdown' }).catch(() => {});
      }
      sendPushToUser(u.id, title, msg, `${SITE}?tg=${u.telegramId || ''}`).catch(() => {});
    }

    res.json({ success: true, totalXp: newXp, rank: newRank.name });
  } catch (e) { console.error('add-points', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/link -------- */
app.post('/api/link', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, uid, displayName } = req.body || {};
  if (!telegramId || !uid) return res.status(400).json({ error: 'telegramId + uid required' });
  try {
    const numeric = Number(telegramId);
    if (!numeric) return res.status(400).json({ error: 'telegramId must be numeric' });

    const byTg = await findUser(telegramId);
    const byUid = await findUser(uid);

    let canonicalId;
    if (byUid && (byUid.xp || 0) > 0) canonicalId = byUid.id;
    else if (byTg) canonicalId = byTg.id;
    else canonicalId = tgKey(telegramId);

    const merged = {
      telegramId: numeric, registered: true, online: true,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (displayName) { merged.displayName = displayName; merged.name = displayName; }

    const xpA = (byTg && byTg.xp) || 0, xpB = (byUid && byUid.xp) || 0;
    if (xpB > xpA) merged.xp = xpB; else if (xpA > 0) merged.xp = xpA;

    const wA = (byTg && byTg.wins) || 0, wB = (byUid && byUid.wins) || 0;
    if (wB > wA) merged.wins = wB; else if (wA > 0) merged.wins = wA;

    await db.collection('users').doc(canonicalId).set(merged, { merge: true });

    if (byTg && byTg.id !== canonicalId) await db.collection('users').doc(byTg.id).delete().catch(() => {});
    if (byUid && byUid.id !== canonicalId) await db.collection('users').doc(byUid.id).delete().catch(() => {});

    res.json({ success: true, canonicalId, xp: merged.xp || 0 });
  } catch (e) { console.error('link', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/register-fcm -------- */
// Website can save an FCM token through the bot (fallback if direct Firestore write fails)
app.post('/api/register-fcm', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid, fcmToken } = req.body || {};
  if (!uid || !fcmToken) return res.status(400).json({ error: 'uid + fcmToken required' });
  try {
    const u = await findUser(uid);
    if (!u) return res.json({ error: 'not_registered' });
    await db.collection('users').doc(u.id).set({
      fcmToken,
      fcmUpdatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    res.json({ success: true });
  } catch (e) { console.error('register-fcm', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/notify — Telegram + FCM -------- */
app.post('/api/notify', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, uid, title, message, url } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message required' });

  const sent = { telegram: false, push: false };

  try {
    let u = null;
    if (uid) u = await findUser(uid);
    else if (telegramId) u = await findUser(telegramId);
    if (!u) return res.json({ skipped: true, reason: 'user_not_found' });

    // 1. Telegram
    if (u.telegramId && u.notifications !== false) {
      const text = title ? `*${title}*\n${message}` : message;
      await bot.sendMessage(u.telegramId, text, {
        parse_mode: 'Markdown',
        reply_markup: url ? { inline_keyboard: [[{ text: 'Open Zono', url }]] } : undefined,
      }).catch(() => {});
      sent.telegram = true;
    }

    // 2. Web push
    if (u.fcmToken) {
      sent.push = await sendPushToUser(u.id, title || 'Zono', message, url || SITE);
    }

    res.json({ success: true, sent });
  } catch (e) { console.error('notify', e); res.status(500).json({ error: 'server_error' }); }
});

/* -------- POST /api/test-push — admin only -------- */
app.post('/api/test-push', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid, title = 'Test', message = 'Push works!' } = req.body || {};
  if (!uid) return res.status(400).json({ error: 'uid required' });
  try {
    const ok = await sendPushToUser(uid, title, message);
    res.json({ success: ok });
  } catch (e) { console.error('test-push', e); res.status(500).json({ error: 'server_error' }); }
});

app.get('/', (req, res) => res.send('Zono Bot v2.1 · Telegram + Firestore + FCM ✅'));

/* ============================================================================
 *  Menus
 * ============================================================================ */

function mainMenu() {
  return {
    inline_keyboard: [
      [{ text: '🎮 Play on Zono', url: SITE }],
      [
        { text: '👤 Profile', callback_data: 'menu_profile' },
        { text: '🏆 Leaderboard', callback_data: 'menu_lb' },
      ],
      [
        { text: '🎁 Daily bonus', callback_data: 'menu_daily' },
        { text: '🕹 Games', callback_data: 'menu_games' },
      ],
      [
        { text: '📊 Stats', callback_data: 'menu_stats' },
        { text: '⚙️ Settings', callback_data: 'menu_settings' },
      ],
      [{ text: '❓ Help', callback_data: 'menu_help' }],
    ],
  };
}

function persistentKeyboard() {
  return {
    keyboard: [
      [{ text: '🎮 Play' }, { text: '👤 Profile' }],
      [{ text: '🏆 Ranks' }, { text: '🎁 Daily' }],
      [{ text: '🕹 Games' }, { text: '❓ Help' }],
    ],
    resize_keyboard: true,
    persistent: true,
  };
}

function gamesMenu() {
  return {
    inline_keyboard: [
      [{ text: '🔫 War Mode', url: `${SITE}/games/war.html` }, { text: '🕵️ Imposter Hour', url: `${SITE}/games/imposter.html` }],
      [{ text: '❌ TicTacToe (chat)', callback_data: 'ttt_new' }, { text: '🐍 Snake', url: `${SITE}/games/snake.html` }],
      [{ text: '🧠 Bluff Club', url: `${SITE}/games/bluff.html` }, { text: '💀 Dead Signal', url: `${SITE}/games/deadsignal.html` }],
      [{ text: '⬅ Back', callback_data: 'menu_main' }],
    ],
  };
}

/* ============================================================================
 *  TicTacToe — MINIMAX
 * ============================================================================ */

const games = {};
const WINS = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];

function checkWinner(b) {
  for (const w of WINS) {
    if (b[w[0]] && b[w[0]] === b[w[1]] && b[w[0]] === b[w[2]]) return b[w[0]];
  }
  return null;
}
function boardFull(b) { return b.every(c => c !== ''); }

function minimax(board, isMax, depth) {
  const winner = checkWinner(board);
  if (winner === 'O') return 10 - depth;
  if (winner === 'X') return depth - 10;
  if (boardFull(board)) return 0;

  if (isMax) {
    let best = -Infinity;
    for (let i = 0; i < 9; i++) {
      if (board[i] === '') {
        board[i] = 'O';
        best = Math.max(best, minimax(board, false, depth + 1));
        board[i] = '';
      }
    }
    return best;
  } else {
    let best = Infinity;
    for (let i = 0; i < 9; i++) {
      if (board[i] === '') {
        board[i] = 'X';
        best = Math.min(best, minimax(board, true, depth + 1));
        board[i] = '';
      }
    }
    return best;
  }
}

function bestMove(board, difficulty = 'hard') {
  const empty = board.map((v, i) => v === '' ? i : -1).filter(i => i !== -1);
  if (!empty.length) return null;
  if (difficulty === 'easy'   && Math.random() < 0.3) return empty[Math.floor(Math.random() * empty.length)];
  if (difficulty === 'medium' && Math.random() < 0.1) return empty[Math.floor(Math.random() * empty.length)];

  let best = -Infinity, move = empty[0];
  for (const i of empty) {
    board[i] = 'O';
    const score = minimax(board, false, 0);
    board[i] = '';
    if (score > best) { best = score; move = i; }
  }
  return move;
}

function boardKeyboard(board) {
  const rows = [];
  for (let r = 0; r < 3; r++) {
    const row = [];
    for (let c = 0; c < 3; c++) {
      const i = r * 3 + c;
      row.push({ text: board[i] || '·', callback_data: 'ttt_' + i });
    }
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

function newTtt(userId, chatId, difficulty = 'hard') {
  games[userId] = { board: Array(9).fill(''), chatId, msgId: null, difficulty };
}

/* ============================================================================
 *  Telegram commands
 * ============================================================================ */

bot.onText(/\/start/, async (msg) => {
  const id = msg.from.id;
  const name = msg.from.first_name || 'Player';
  try {
    let u = await findUser(id);
    if (!u) {
      await saveTelegramUser(id, {
        telegramId: id, uid: tgKey(id),
        displayName: name, name,
        xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0,
        registered: true, online: true, notifications: true,
        lastSeen: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
      });
      bot.sendMessage(msg.chat.id,
        `🎮 Welcome to *Zono*, ${name}!\n\n` +
        `Your account is live. Tap below to get started:\n\n` +
        `💡 Tip: I'll notify you when friends come online, ranks change, or invites arrive.`,
        { parse_mode: 'Markdown', reply_markup: mainMenu() });
    } else {
      await saveTelegramUser(id, {
        registered: true, displayName: name, name,
        online: true, lastSeen: FieldValue.serverTimestamp(),
      });
      bot.sendMessage(msg.chat.id,
        `👋 Welcome back, *${name}*!\n\nWhat would you like to do?`,
        { parse_mode: 'Markdown', reply_markup: mainMenu() });
    }
  } catch (e) { console.error('/start', e); bot.sendMessage(msg.chat.id, '⚠️ Try /start again.'); }
});

bot.onText(/\/menu/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, '📋 *Main Menu*', { parse_mode: 'Markdown', reply_markup: mainMenu() });
});

bot.onText(/\/profile/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    if (!u) return needRegister(msg.chat.id);
    const rank = rankFor(u.xp || 0);
    const next = nextRank(u.xp || 0);
    const pct = next ? Math.min(1, ((u.xp || 0) - rank.min) / (next.min - rank.min)) : 1;

    let text = `${rank.icon} *${u.displayName || u.name || 'Player'}*\n\n`;
    text += `*Rank:* ${rank.name}\n`;
    text += `*XP:* ${fmt(u.xp)}`;
    if (next) text += ` / ${fmt(next.min)} (${Math.round(pct * 100)}%)`;
    text += `\n`;
    if (next) text += `\`${bar(pct)}\`\n`;
    text += `\n*Wins:* ${u.wins || 0}\n`;
    text += `*Matches:* ${u.gamesPlayed || 0}\n`;
    text += `*Kills:* ${u.kills || 0}\n`;
    if (u.fcmToken) text += `*Push:* ✅ enabled\n`; else text += `*Push:* ⚪ not set\n`;

    bot.sendMessage(msg.chat.id, text, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '✏️ Open website', url: `${SITE}?tg=${msg.from.id}` }]] },
    });
  } catch (e) { console.error('/profile', e); }
});

bot.onText(/\/stats/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const games = u.gamesPlayed || 0;
    const wins = u.wins || 0;
    const losses = u.losses || 0;
    const draws = u.draws || 0;
    const kills = u.kills || 0;
    const winRate = games ? Math.round((wins / games) * 100) : 0;
    const kd = wins ? (kills / Math.max(games - wins, 1)).toFixed(2) : kills.toFixed(2);

    let text = `📊 *Your Stats*\n\n`;
    text += `*Win rate:* ${winRate}%\n`;
    text += `*W / L / D:* ${wins} / ${losses} / ${draws}\n`;
    text += `*K/D:* ${kd}\n`;
    text += `*Total XP:* ${fmt(u.xp)}\n`;
    text += `*Favourite game:* ${u.lastGame || 'Unknown'}\n`;
    text += `*Daily streak:* ${u.dailyStreak || 0} 🔥\n`;

    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/stats', e); }
});

bot.onText(/\/leaderboard/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const rows = await leaderboard(10);
    if (!rows) return bot.sendMessage(msg.chat.id, '🏆 Leaderboard is empty. Be the first!');
    bot.sendMessage(msg.chat.id, leaderboardText(rows), { parse_mode: 'Markdown' });
  } catch (e) { console.error('/leaderboard', e); }
});

bot.onText(/\/daily/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    if (!u) return needRegister(msg.chat.id);
    const today = new Date().toISOString().slice(0, 10);
    if (u.lastDaily === today) {
      return bot.sendMessage(msg.chat.id, '⏳ Already claimed today. Come back tomorrow.');
    }
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const streak = u.lastDaily === yesterday ? (u.dailyStreak || 0) + 1 : 1;
    const bonus = 50 + Math.min(streak * 10, 100);

    await db.collection('users').doc(u.id).set({
      xp: FieldValue.increment(bonus),
      lastDaily: today,
      dailyStreak: streak,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    const fresh = await findUser(msg.from.id);
    bot.sendMessage(msg.chat.id,
      `🎁 *Daily bonus!*\n\n+${bonus} XP (streak ${streak} 🔥)\nTotal: ${fmt(fresh.xp)} XP`,
      { parse_mode: 'Markdown' });
  } catch (e) { console.error('/daily', e); }
});

bot.onText(/\/play/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}`;
  bot.sendMessage(msg.chat.id, `🎮 Open Zono:\n${url}`, {
    reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url }]] },
  });
});

bot.onText(/\/link/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}&link=1`;
  bot.sendMessage(msg.chat.id,
    `🔗 *Link your website account*\n\nOpen the site while logged in. Your progress will be merged.`,
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: 'Open Zono', url }]] } });
});

bot.onText(/\/notify\s*(.*)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const arg = (match[1] || '').trim().toLowerCase();
    const u = await findUser(msg.from.id);
    if (arg === 'off') {
      await db.collection('users').doc(u.id).set({ notifications: false }, { merge: true });
      return bot.sendMessage(msg.chat.id, '🔕 Notifications off (Telegram + web push).');
    }
    if (arg === 'on') {
      await db.collection('users').doc(u.id).set({ notifications: true }, { merge: true });
      return bot.sendMessage(msg.chat.id, '🔔 Notifications on.');
    }
    const status = u.notifications === false ? '🔕 Off' : '🔔 On';
    const fcmStatus = u.fcmToken ? '✅ connected' : '⚪ not set (open site → Enable notifications)';
    bot.sendMessage(msg.chat.id,
      `Notifications: *${status}*\nWeb push: ${fcmStatus}\n\nUse:\n/notify on\n/notify off`,
      { parse_mode: 'Markdown' });
  } catch (e) { console.error('/notify', e); }
});

bot.onText(/\/history/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const snap = await db.collection('matchHistory')
      .where('uid', '==', u.id)
      .orderBy('at', 'desc')
      .limit(10).get();
    if (snap.empty) return bot.sendMessage(msg.chat.id, '📜 No matches yet. Go play!');
    let text = '📜 *Last 10 matches*\n\n';
    snap.forEach(d => {
      const m = d.data();
      const res = m.won ? '✅' : '❌';
      const when = m.at?.toDate ? m.at.toDate().toLocaleDateString() : '—';
      text += `${res} *${m.game}* — ${m.won ? 'Won' : 'Lost'} · +${m.xp || 0} XP · ${when}\n`;
    });
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/history', e); }
});

bot.onText(/\/friends/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    if (!u) return needRegister(msg.chat.id);

    const q = await db.collection('friendships')
      .where('participants', 'array-contains', u.id)
      .where('status', '==', 'accepted')
      .limit(20).get();
    if (q.empty) return bot.sendMessage(msg.chat.id, '👥 No friends yet. Add some on the website!');

    const friends = [];
    await Promise.all(q.docs.map(async d => {
      const uid = (d.data().participants || []).find(x => x !== u.id);
      if (!uid) return;
      const s = await db.collection('users').doc(uid).get();
      if (s.exists) friends.push({ uid, ...s.data() });
    }));

    let text = '👥 *Friends*\n\n';
    friends.forEach(f => {
      const online = f.online ? '🟢' : '⚫';
      const rank = rankFor(f.xp).name;
      text += `${online} *${f.displayName || f.name || 'Player'}* — ${rank}\n`;
    });
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/friends', e); }
});

bot.onText(/\/invite\s+(\S+)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const code = (match[1] || '').trim().toUpperCase();
    if (code.length < 4) return bot.sendMessage(msg.chat.id, 'Usage: /invite CODE');

    let found = null;
    let snap = await db.collection('matches').where('__name__', '==', code).get();
    if (!snap.empty) found = { id: snap.docs[0].id, data: snap.docs[0].data() };
    if (!found) {
      snap = await db.collection('warMatches').where('__name__', '==', code).get();
      if (!snap.empty) found = { id: snap.docs[0].id, data: snap.docs[0].data() };
    }
    if (!found) return bot.sendMessage(msg.chat.id, `No lobby found with code \`${code}\``, { parse_mode: 'Markdown' });
    bot.sendMessage(msg.chat.id,
      `🎯 *Lobby found*\nGame: ${found.data.gameId}\nPlayers: ${(found.data.players || []).length}/${found.data.maxPlayers || 8}`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🚪 Join lobby', url: `${SITE}/games/lobby.html?match=${found.id}` }]] },
      });
  } catch (e) { console.error('/invite', e); }
});

bot.onText(/\/report\s+(.+)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    await db.collection('feedback').add({
      uid: u.id, telegramId: msg.from.id,
      name: u.displayName || u.name,
      text: match[1].trim(),
      at: FieldValue.serverTimestamp(),
    });
    bot.sendMessage(msg.chat.id, '✅ Report sent. Thanks!');
  } catch (e) { console.error('/report', e); }
});

bot.onText(/\/games/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, '🕹 *Choose a game*', { parse_mode: 'Markdown', reply_markup: gamesMenu() });
});

bot.onText(/\/help/, async (msg) => {
  bot.sendMessage(msg.chat.id,
    `🆘 *Zono Bot Help*\n\n` +
    `*Account*\n` +
    `/start — create account\n` +
    `/profile — your stats\n` +
    `/stats — detailed stats\n` +
    `/link — link website account\n` +
    `/notify on|off — toggle notifications\n\n` +
    `*Play*\n` +
    `/play — open website\n` +
    `/games — game menu\n` +
    `/tictactoe — play in chat\n` +
    `/invite CODE — join a lobby\n\n` +
    `*Social*\n` +
    `/friends — friend list\n` +
    `/leaderboard — top 10\n` +
    `/daily — daily bonus\n` +
    `/history — recent matches\n\n` +
    `*Other*\n` +
    `/report text — send feedback\n` +
    `/help — this message`,
    { parse_mode: 'Markdown' });
});

bot.onText(/\/tictactoe(?:\s+(easy|medium|hard))?/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const difficulty = match[1] || 'hard';
    newTtt(msg.from.id, msg.chat.id, difficulty);
    const m = await bot.sendMessage(msg.chat.id,
      `❌ *TicTacToe* (${difficulty})\n\nYou are *X*. Tap a square:`,
      { parse_mode: 'Markdown', reply_markup: boardKeyboard(games[msg.from.id].board) });
    games[msg.from.id].msgId = m.message_id;
  } catch (e) { console.error('/tictactoe', e); }
});

/* Persistent keyboard text */
bot.on('message', async (msg) => {
  const text = msg.text;
  if (!text || text.startsWith('/')) return;
  const id = msg.from.id;
  if (!await isRegistered(id)) return needRegister(msg.chat.id);

  const map = {
    '🎮 Play':     '/play',
    '👤 Profile':  '/profile',
    '🏆 Ranks':    '/leaderboard',
    '🎁 Daily':    '/daily',
    '🕹 Games':    '/games',
    '❓ Help':     '/help',
  };
  const cmd = map[text];
  if (cmd) bot.emit('text', { from: msg.from, chat: msg.chat, text: cmd });
});

/* ============================================================================
 *  Callback query handler
 * ============================================================================ */

bot.on('callback_query', async (q) => {
  try {
    const data = q.data || '';
    const userId = q.from.id;
    const chatId = q.message.chat.id;

    if (data === 'do_start') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/start' });
    }
    if (data === 'menu_main') {
      bot.answerCallbackQuery(q.id);
      return bot.editMessageText('📋 *Main Menu*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: mainMenu() });
    }
    if (data === 'menu_profile') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/profile' });
    }
    if (data === 'menu_lb') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/leaderboard' });
    }
    if (data === 'menu_daily') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/daily' });
    }
    if (data === 'menu_games') {
      bot.answerCallbackQuery(q.id);
      return bot.editMessageText('🕹 *Choose a game*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: gamesMenu() });
    }
    if (data === 'menu_stats') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/stats' });
    }
    if (data === 'menu_help') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/help' });
    }
    if (data === 'menu_settings') {
      bot.answerCallbackQuery(q.id);
      const u = await findUser(userId);
      const notifOn = u?.notifications !== false;
      const fcmOn = !!u?.fcmToken;
      return bot.editMessageText('⚙️ *Settings*', {
        chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: notifOn ? '🔔 Notifications: ON' : '🔕 Notifications: OFF', callback_data: notifOn ? 'set_notif_off' : 'set_notif_on' }],
            [{ text: fcmOn ? '📱 Web push: connected' : '📱 Web push: not set', url: `${SITE}` }],
            [{ text: '🔗 Link account', url: `${SITE}?tg=${userId}&link=1` }],
            [{ text: '⬅ Back', callback_data: 'menu_main' }],
          ],
        },
      });
    }
    if (data === 'set_notif_on' || data === 'set_notif_off') {
      const u = await findUser(userId);
      await db.collection('users').doc(u.id).set({ notifications: data === 'set_notif_on' }, { merge: true });
      bot.answerCallbackQuery(q.id, { text: 'Saved' });
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/menu_settings' });
    }

    if (data.startsWith('ttt_')) {
      const idx = parseInt(data.split('_')[1], 10);
      const g = games[userId];
      if (!g) return bot.answerCallbackQuery(q.id, { text: 'Send /tictactoe to start' });
      if (g.board[idx] !== '') return bot.answerCallbackQuery(q.id, { text: 'Taken' });

      g.board[idx] = 'X';
      bot.answerCallbackQuery(q.id);

      if (checkWinner(g.board) === 'X') {
        const u = await findUser(userId);
        const docId = u ? u.id : tgKey(userId);
        await db.collection('users').doc(docId).set({
          xp: FieldValue.increment(20),
          wins: FieldValue.increment(1),
          gamesPlayed: FieldValue.increment(1),
          lastGame: 'tictactoe',
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        const fresh = await findUser(userId);
        await bot.editMessageText(
          `🎉 *You won!* +20 XP.\nTotal: ${fmt(fresh.xp)} XP\n\nSend /tictactoe to play again.`,
          { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      if (boardFull(g.board)) {
        await bot.editMessageText('🤝 *Draw!* Send /tictactoe to try again.',
          { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
const botIdx = bestMove(g.board, g.difficulty || 'hard');
      g.board[botIdx] = 'O';

      if (checkWinner(g.board) === 'O') {
        await bot.editMessageText('🤖 *Bot won.* Send /tictactoe to retry.',
          { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      if (boardFull(g.board)) {
        await bot.editMessageText('🤝 *Draw!* Send /tictactoe to try again.',
          { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      await bot.editMessageText('Your turn — you are *X*',
        { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown', reply_markup: boardKeyboard(g.board) });
    }
  } catch (e) { console.error('callback_query', e); try { bot.answerCallbackQuery(q.id); } catch (_) {} }
});

/* ============================================================================
 *  Admin commands
 * ============================================================================ */

function isAdmin(id) { return ADMIN_IDS.includes(id); }

bot.onText(/\/broadcast\s+(.+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Admin only');
  const text = match[1].trim();
  const snap = await db.collection('users').where('registered', '==', true).get();
  let sent = 0, failed = 0;
  for (const d of snap.docs) {
    const u = d.data();
    if (u.telegramId && u.notifications !== false) {
      try { await bot.sendMessage(u.telegramId, `📢 *Announcement*\n\n${text}`, { parse_mode: 'Markdown' }); sent++; }
      catch { failed++; }
    }
    if (u.fcmToken) sendPushToUser(d.id, '📢 Zono', text).catch(() => {});
  }
  bot.sendMessage(msg.chat.id, `📢 Broadcast: ${sent} Telegram, web pushes queued`);
});

bot.onText(/\/give\s+(\S+)\s+(\d+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Admin only');
  const target = match[1], amount = parseInt(match[2], 10);
  const u = await findUser(target);
  if (!u) return bot.sendMessage(msg.chat.id, 'User not found');
  await db.collection('users').doc(u.id).set({ xp: FieldValue.increment(amount) }, { merge: true });
  bot.sendMessage(msg.chat.id, `✅ Gave ${amount} XP to ${u.displayName || u.name}`);
  if (u.telegramId) bot.sendMessage(u.telegramId, `🎁 You received ${amount} XP from an admin!`).catch(() => {});
  if (u.fcmToken) sendPushToUser(u.id, '🎁 Bonus XP', `You received ${amount} XP from an admin!`).catch(() => {});
});

/* ============================================================================
 *  Proactive — friend online notification (Telegram + FCM)
 * ============================================================================ */

const onlineState = new Map();

const presenceUnsub = db.collection('users')
  .where('online', '==', true)
  .onSnapshot(snap => {
    snap.docChanges().forEach(change => {
      if (change.type === 'added') {
        const uid = change.doc.id;
        const was = onlineState.get(uid);
        if (was === false) {
          notifyFriendsOnline(uid, change.doc.data()).catch(() => {});
        }
        onlineState.set(uid, true);
      } else if (change.type === 'removed') {
        onlineState.set(change.doc.id, false);
      }
    });
  });

async function notifyFriendsOnline(uid, data) {
  if (!data) return;
  const name = data.displayName || data.name || 'A friend';
  const q = await db.collection('friendships')
    .where('participants', 'array-contains', uid)
    .where('status', '==', 'accepted')
    .limit(10).get();

  for (const d of q.docs) {
    const other = (d.data().participants || []).find(x => x !== uid);
    if (!other) continue;
    const s = await db.collection('users').doc(other).get();
    if (!s.exists) continue;
    const o = s.data();

    // Telegram
    if (o.telegramId && o.notifications !== false) {
      bot.sendMessage(o.telegramId, `🟢 *${name}* just came online!\n\nTap to play: ${SITE}`).catch(() => {});
    }
    // Web push
    if (o.fcmToken && o.notifications !== false) {
      sendPushToUser(other, '🟢 Friend online', `${name} is now online on Zono!`, SITE).catch(() => {});
    }
  }
}

/* ============================================================================
 *  Startup
 * ============================================================================ */

if (!WEBHOOK_URL) {
  const server = app.listen(PORT, () =>
    console.log(`✅ Zono Bot v2.1 running on port ${PORT} (polling + FCM)`));
  function shutdown(sig) {
    console.log(`\n${sig} received, shutting down…`);
    try { bot.stopPolling(); } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
} else {
  console.log(`✅ Zono Bot v2.1 running (webhook mode + FCM) on ${WEBHOOK_URL}`);
}