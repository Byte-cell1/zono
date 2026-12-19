/* ============================================================================
 *  ZONO GAMES BOT — Telegram + Firestore + FCM
 *  Version 2.2 — friend requests, notifications, full FCM
 * ============================================================================ */

const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const admin = require('firebase-admin');

process.on('unhandledRejection', (err) => console.error('[UNHANDLED]', err));
process.on('uncaughtException',  (err) => console.error('[UNCAUGHT]',  err));

const REQUIRED = ['BOT_TOKEN', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_CLIENT_EMAIL'];
for (const k of REQUIRED) {
  if (!process.env[k]) { console.error(`❌ Missing env: ${k}`); process.exit(1); }
}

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

const token         = process.env.BOT_TOKEN;
const SITE          = process.env.SITE || 'https://zono.onrender.com';
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const ADMIN_IDS     = (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean).map(Number);
const WEBHOOK_URL   = process.env.WEBHOOK_URL || '';
const PORT          = process.env.PORT || 3000;

const bot = WEBHOOK_URL
  ? new TelegramBot(token, { webHook: { port: PORT } })
  : new TelegramBot(token, { polling: { interval: 800 } });

if (WEBHOOK_URL) bot.setWebHook(`${WEBHOOK_URL}/bot${token}`).catch(e => console.error('setWebHook:', e));
else bot.on('polling_error', (e) => console.error('polling_error:', e.code, e.message));
bot.on('webhook_error', (e) => console.error('webhook_error:', e.code, e.message));

const app = express();
app.use(express.json({ limit: '64kb' }));

const rateBuckets = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now - b.start > 10000) { b = { start: now, count: 0 }; rateBuckets.set(ip, b); }
  b.count++;
  if (b.count > 10) return res.status(429).json({ error: 'rate_limited' });
  next();
}

function checkSecret(req, res) {
  if (!SHARED_SECRET) {
    if (process.env.NODE_ENV === 'production') { res.status(500).json({ error: 'server_misconfigured_no_secret' }); return false; }
    return true;
  }
  if (req.headers['x-shared-secret'] !== SHARED_SECRET) { res.status(403).json({ error: 'forbidden' }); return false; }
  return true;
}

/* ---------- Firestore helpers ---------- */
const tgKey = (id) => 'tg_' + id;

async function findUser(idOrUid) {
  if (idOrUid == null) return null;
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
  const q = await db.collection('users').where('telegramId', '==', Number(telegramId)).limit(1).get();
  return q.empty ? null : { id: q.docs[0].id, ...q.docs[0].data() };
}

async function saveTelegramUser(telegramId, data) {
  await db.collection('users').doc(tgKey(telegramId)).set(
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
function rankFor(xp) { const x = xp || 0; for (let i = RANKS.length - 1; i >= 0; i--) if (x >= RANKS[i].min) return RANKS[i]; return RANKS[0]; }
function nextRank(xp) { const r = rankFor(xp || 0); const i = RANKS.indexOf(r); return RANKS[i + 1] || null; }
function fmt(n) { return Number(n || 0).toLocaleString(); }
function bar(pct, len = 12) { const f = Math.round(pct * len); return '█'.repeat(f) + '░'.repeat(len - f); }

/* ---------- FCM ---------- */
async function sendPushToUser(uid, title, body, url = SITE) {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) return false;
    const u = snap.data();
    if (!u.fcmToken) return false;
    if (u.notifications === false) return false;

    await fcm.send({
      token: u.fcmToken,
      notification: { title, body, icon: '/icon-192.png' },
      data: { url, click_action: url },
      webpush: {
        fcmOptions: { link: url },
        notification: { icon: '/icon-192.png', badge: '/icon-192.png', vibrate: [100, 50, 100] },
      },
    });
    return true;
  } catch (e) {
    if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token') {
      await db.collection('users').doc(uid).update({ fcmToken: FieldValue.delete() }).catch(() => {});
    } else {
      console.warn('sendPushToUser:', e.message);
    }
    return false;
  }
}

async function sendTelegramToUser(u, text, opts = {}) {
  if (!u || !u.telegramId || u.notifications === false) return false;
  try {
    await bot.sendMessage(u.telegramId, text, opts);
    return true;
  } catch (e) {
    console.warn('sendTelegramToUser:', e.message);
    return false;
  }
}

/* ============================================================================
 *  HTTP API
 * ============================================================================ */
app.get('/healthz', async (req, res) => {
  try {
    const c = await db.collection('users').count().get();
    res.json({ ok: true, uptime: Math.floor(process.uptime()), users: c.data().count, mode: WEBHOOK_URL ? 'webhook' : 'polling', push: 'fcm', ts: Date.now() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/get-user/:id', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  try {
    const u = await findUser(req.params.id);
    if (!u) return res.json({ exists: false });
    res.json({ exists: true, user: {
      name: u.displayName || u.name || 'Player',
      xp: u.xp || 0, wins: u.wins || 0, kills: u.kills || 0,
      gamesPlayed: u.gamesPlayed || 0, rank: rankFor(u.xp).name,
      registered: !!u.registered, hasFcm: !!u.fcmToken,
    }});
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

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
      registered: true, online: true, notifications: true,
      lastSeen: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true, exists: false });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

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
      xp: FieldValue.increment(Number(points) || 0),
      wins: FieldValue.increment(Number(winBonus) || 0),
      kills: FieldValue.increment(Number(kills) || 0),
      gamesPlayed: FieldValue.increment(1),
      lastGame: game || null,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    if (newRank.id !== oldRank.id) {
      await sendTelegramToUser(u,
        `🎉 *Rank up!* You reached *${newRank.name}* ${newRank.icon}\nYou now have ${fmt(newXp)} XP.`,
        { parse_mode: 'Markdown' });
      await sendPushToUser(u.id, `🎉 Rank up: ${newRank.name}`, `You reached ${newRank.name} with ${fmt(newXp)} XP!`);
    }

    res.json({ success: true, totalXp: newXp, rank: newRank.name });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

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

    const merged = { telegramId: numeric, registered: true, online: true, updatedAt: FieldValue.serverTimestamp() };
    if (displayName) { merged.displayName = displayName; merged.name = displayName; }

    const xpA = (byTg && byTg.xp) || 0, xpB = (byUid && byUid.xp) || 0;
    if (xpB > xpA) merged.xp = xpB; else if (xpA > 0) merged.xp = xpA;
    const wA = (byTg && byTg.wins) || 0, wB = (byUid && byUid.wins) || 0;
    if (wB > wA) merged.wins = wB; else if (wA > 0) merged.wins = wA;

    await db.collection('users').doc(canonicalId).set(merged, { merge: true });
    if (byTg && byTg.id !== canonicalId) await db.collection('users').doc(byTg.id).delete().catch(() => {});
    if (byUid && byUid.id !== canonicalId) await db.collection('users').doc(byUid.id).delete().catch(() => {});

    res.json({ success: true, canonicalId, xp: merged.xp || 0 });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/register-fcm', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid, fcmToken } = req.body || {};
  if (!uid || !fcmToken) return res.status(400).json({ error: 'uid + fcmToken required' });
  try {
    const u = await findUser(uid);
    if (!u) return res.json({ error: 'not_registered' });
    await db.collection('users').doc(u.id).set({ fcmToken, fcmUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
    res.json({ success: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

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

    if (u.telegramId && u.notifications !== false) {
      const text = title ? `*${title}*\n${message}` : message;
      sent.telegram = await sendTelegramToUser(u, text, {
        parse_mode: 'Markdown',
        reply_markup: url ? { inline_keyboard: [[{ text: 'Open Zono', url }]] } : undefined,
      });
    }
    if (u.fcmToken) sent.push = await sendPushToUser(u.id, title || 'Zono', message, url || SITE);
    res.json({ success: true, sent });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/test-push', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid, title = 'Test', message = 'Push works!' } = req.body || {};
  if (!uid) return res.status(400).json({ error: 'uid required' });
  try { res.json({ success: await sendPushToUser(uid, title, message) }); }
  catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/', (req, res) => res.send('Zono Bot v2.2 · Telegram + Firestore + FCM + friend requests ✅'));

/* ============================================================================
 *  Friend request listener — notifies when someone sends you a friend request
 * ============================================================================ */

const pendingFriendNotified = new Set(); // friendship doc ids already sent

db.collection('friendships')
  .where('status', '==', 'pending')
  .onSnapshot(async snap => {
    for (const change of snap.docChanges()) {
      if (change.type !== 'added') continue;
      const data = change.doc.data();
      if (!data || !data.receiver || !data.sender) continue;
      if (pendingFriendNotified.has(change.doc.id)) continue;
      pendingFriendNotified.add(change.doc.id);

      // Find the receiver's user doc so we can message them
      const receiver = await findUser(data.receiver);
      if (!receiver) continue;

      // Find the sender's info to display
      let senderName = 'Someone';
      try {
        const sSnap = await db.collection('users').doc(data.sender).get();
        if (sSnap.exists) senderName = sSnap.data().displayName || sSnap.data().name || 'Someone';
      } catch (e) {}

      const friendshipId = change.doc.id;

      // Telegram message with accept/reject buttons
      if (receiver.telegramId) {
        await bot.sendMessage(receiver.telegramId,
          `👥 *New friend request*\n\n*${senderName}* wants to be your friend on Zono.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [[
                { text: '✅ Accept', callback_data: 'friend_accept:' + friendshipId },
                { text: '❌ Reject', callback_data: 'friend_reject:' + friendshipId },
              ]],
            },
          }).catch(() => {});
      }

      // Web push notification
      await sendPushToUser(receiver.id, '👥 New friend request', `${senderName} wants to be your friend`, `${SITE}?tab=friends`);
    }
  }, err => console.error('friendship listener:', err.message));

/* ============================================================================
 *  Menus
 * ============================================================================ */
function mainMenu() {
  return { inline_keyboard: [
    [{ text: '🎮 Play on Zono', url: SITE }],
    [{ text: '👤 Profile', callback_data: 'menu_profile' }, { text: '🏆 Leaderboard', callback_data: 'menu_lb' }],
    [{ text: '🎁 Daily bonus', callback_data: 'menu_daily' }, { text: '🕹 Games', callback_data: 'menu_games' }],
    [{ text: '👥 Friends', callback_data: 'menu_friends' }, { text: '📊 Stats', callback_data: 'menu_stats' }],
    [{ text: '⚙️ Settings', callback_data: 'menu_settings' }, { text: '❓ Help', callback_data: 'menu_help' }],
  ]};
}
function gamesMenu() {
  return { inline_keyboard: [
    [{ text: '🔫 War Mode', url: `${SITE}/games/war.html` }, { text: '🕵️ Imposter Hour', url: `${SITE}/games/imposter.html` }],
    [{ text: '❌ TicTacToe (chat)', callback_data: 'ttt_new' }, { text: '🐍 Snake', url: `${SITE}/games/snake.html` }],
    [{ text: '🧠 Bluff Club', url: `${SITE}/games/bluff.html` }, { text: '💀 Dead Signal', url: `${SITE}/games/deadsignal.html` }],
    [{ text: '⬅ Back', callback_data: 'menu_main' }],
  ]};
}

/* ============================================================================
 *  TicTacToe minimax
 * ============================================================================ */
const games = {};
const WINS = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function checkWinner(b) { for (const w of WINS) if (b[w[0]] && b[w[0]] === b[w[1]] && b[w[0]] === b[w[2]]) return b[w[0]]; return null; }
function boardFull(b) { return b.every(c => c !== ''); }
function minimax(board, isMax, depth) {
  const w = checkWinner(board);
  if (w === 'O') return 10 - depth;
  if (w === 'X') return depth - 10;
  if (boardFull(board)) return 0;
  if (isMax) {
    let best = -Infinity;
    for (let i = 0; i < 9; i++) if (board[i] === '') { board[i] = 'O'; best = Math.max(best, minimax(board, false, depth + 1)); board[i] = ''; }
    return best;
  } else {
    let best = Infinity;
    for (let i = 0; i < 9; i++) if (board[i] === '') { board[i] = 'X'; best = Math.min(best, minimax(board, true, depth + 1)); board[i] = ''; }
    return best;
  }
}
function bestMove(board, difficulty = 'hard') {
  const empty = board.map((v, i) => v === '' ? i : -1).filter(i => i !== -1);
  if (!empty.length) return null;
  if (difficulty === 'easy' && Math.random() < 0.3) return empty[Math.floor(Math.random() * empty.length)];
  if (difficulty === 'medium' && Math.random() < 0.1) return empty[Math.floor(Math.random() * empty.length)];
  let best = -Infinity, move = empty[0];
  for (const i of empty) { board[i] = 'O'; const s = minimax(board, false, 0); board[i] = ''; if (s > best) { best = s; move = i; } }
  return move;
}
function boardKeyboard(b) {
  const rows = [];
  for (let r = 0; r < 3; r++) { const row = []; for (let c = 0; c < 3; c++) { const i = r*3+c; row.push({ text: b[i] || '·', callback_data: 'ttt_' + i }); } rows.push(row); }
  return { inline_keyboard: rows };
}
function newTtt(userId, chatId, difficulty = 'hard') {
  games[userId] = { board: Array(9).fill(''), chatId, msgId: null, difficulty };
}

/* ============================================================================
 *  Commands
 * ============================================================================ */
bot.onText(/\/start/, async (msg) => {
  const id = msg.from.id, name = msg.from.first_name || 'Player';
  try {
    let u = await findUser(id);
    if (!u) {
      await saveTelegramUser(id, {
        telegramId: id, uid: tgKey(id), displayName: name, name,
        xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0,
        registered: true, online: true, notifications: true,
        lastSeen: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
      });
      bot.sendMessage(msg.chat.id,
        `🎮 Welcome to *Zono*, ${name}!\n\nYour account is live. Tap below:`,
        { parse_mode: 'Markdown', reply_markup: mainMenu() });
    } else {
      await saveTelegramUser(id, { registered: true, displayName: name, name, online: true, lastSeen: FieldValue.serverTimestamp() });
      bot.sendMessage(msg.chat.id, `👋 Welcome back, *${name}*!\n\nWhat would you like to do?`, { parse_mode: 'Markdown', reply_markup: mainMenu() });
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
    const rank = rankFor(u.xp || 0), next = nextRank(u.xp || 0);
    const pct = next ? Math.min(1, ((u.xp || 0) - rank.min) / (next.min - rank.min)) : 1;

    let text = `${rank.icon} *${u.displayName || u.name || 'Player'}*\n\n`;
    text += `*Rank:* ${rank.name}\n*XP:* ${fmt(u.xp)}${next ? ' / ' + fmt(next.min) + ' (' + Math.round(pct*100) + '%)' : ''}\n`;
    if (next) text += `\`${bar(pct)}\`\n`;
    text += `\n*Wins:* ${u.wins || 0}\n*Matches:* ${u.gamesPlayed || 0}\n*Kills:* ${u.kills || 0}\n`;
    text += `*Push:* ${u.fcmToken ? '✅ enabled' : '⚪ not set'}\n`;

    bot.sendMessage(msg.chat.id, text, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '✏️ Open website', url: `${SITE}?tg=${msg.from.id}` }]] },
    });
  } catch (e) { console.error(e); }
});

bot.onText(/\/stats/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const games = u.gamesPlayed || 0, wins = u.wins || 0;
    const winRate = games ? Math.round((wins / games) * 100) : 0;
    const kd = wins ? ((u.kills || 0) / Math.max(games - wins, 1)).toFixed(2) : (u.kills || 0).toFixed(2);
    bot.sendMessage(msg.chat.id,
      `📊 *Your Stats*\n\n*Win rate:* ${winRate}%\n*W / L / D:* ${wins} / ${u.losses || 0} / ${u.draws || 0}\n*K/D:* ${kd}\n*Total XP:* ${fmt(u.xp)}\n*Daily streak:* ${u.dailyStreak || 0} 🔥`,
      { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/leaderboard/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const snap = await db.collection('users').orderBy('xp', 'desc').limit(10).get();
    const rows = [];
    snap.forEach(d => { const u = d.data() || {}; if (!u.registered || (u.xp || 0) <= 0) return; rows.push({ name: u.displayName || u.name || 'Player', xp: u.xp || 0, wins: u.wins || 0 }); });
    if (!rows.length) return bot.sendMessage(msg.chat.id, '🏆 Leaderboard is empty. Be the first!');
    let t = '🏆 *Zono Leaderboard*\n\n';
    rows.forEach((r, i) => { const m = ['🥇','🥈','🥉'][i] || `${i+1}.`; t += `${m} *${r.name}* — ${fmt(r.xp)} XP · ${r.wins} wins\n`; });
    bot.sendMessage(msg.chat.id, t, { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/daily/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const today = new Date().toISOString().slice(0, 10);
    if (u.lastDaily === today) return bot.sendMessage(msg.chat.id, '⏳ Already claimed today.');
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const streak = u.lastDaily === yesterday ? (u.dailyStreak || 0) + 1 : 1;
    const bonus = 50 + Math.min(streak * 10, 100);
    await db.collection('users').doc(u.id).set({ xp: FieldValue.increment(bonus), lastDaily: today, dailyStreak: streak, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    const fresh = await findUser(msg.from.id);
    bot.sendMessage(msg.chat.id, `🎁 *Daily bonus!*\n\n+${bonus} XP (streak ${streak} 🔥)\nTotal: ${fmt(fresh.xp)} XP`, { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/play/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}`;
  bot.sendMessage(msg.chat.id, `🎮 Open Zono:\n${url}`, { reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url }]] } });
});

bot.onText(/\/link/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}&link=1`;
  bot.sendMessage(msg.chat.id, `🔗 *Link your website account*\n\nOpen the site while logged in.`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: 'Open Zono', url }]] } });
});

bot.onText(/\/notify\s*(.*)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const arg = (match[1] || '').trim().toLowerCase();
    const u = await findUser(msg.from.id);
    if (arg === 'off') { await db.collection('users').doc(u.id).set({ notifications: false }, { merge: true }); return bot.sendMessage(msg.chat.id, '🔕 Notifications off.'); }
    if (arg === 'on')  { await db.collection('users').doc(u.id).set({ notifications: true },  { merge: true }); return bot.sendMessage(msg.chat.id, '🔔 Notifications on.'); }
    const status = u.notifications === false ? '🔕 Off' : '🔔 On';
    const fcmStatus = u.fcmToken ? '✅ connected' : '⚪ not set (open site → Enable notifications)';
    bot.sendMessage(msg.chat.id, `Notifications: *${status}*\nWeb push: ${fcmStatus}\n\nUse:\n/notify on\n/notify off`, { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/friends/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);

    // Pending friend requests addressed to me
    const pendingQ = await db.collection('friendships')
      .where('receiver', '==', u.id)
      .where('status', '==', 'pending')
      .limit(10).get();

    // Accepted friendships
    const acceptedQ = await db.collection('friendships')
      .where('participants', 'array-contains', u.id)
      .where('status', '==', 'accepted')
      .limit(20).get();

    let text = '';
    const buttons = [];

    if (!pendingQ.empty) {
      text += '📥 *Pending requests*\n';
      for (const d of pendingQ.docs) {
        const fData = d.data();
        let senderName = 'Player';
        try { const s = await db.collection('users').doc(fData.sender).get(); if (s.exists) senderName = s.data().displayName || s.data().name || 'Player'; } catch (e) {}
        text += `• ${senderName} — /accept_${d.id.slice(0,8)}\n`;
        buttons.push([
          { text: `✅ Accept ${senderName}`, callback_data: 'friend_accept:' + d.id },
          { text: '❌ Reject', callback_data: 'friend_reject:' + d.id },
        ]);
      }
      text += '\n';
    }

    if (!acceptedQ.empty) {
      text += '👥 *Friends*\n';
      const friends = [];
      await Promise.all(acceptedQ.docs.map(async d => {
        const uid = (d.data().participants || []).find(x => x !== u.id);
        if (!uid) return;
        const s = await db.collection('users').doc(uid).get();
        if (s.exists) friends.push({ uid, ...s.data() });
      }));
      friends.forEach(f => {
        const online = f.online ? '🟢' : '⚫';
        text += `${online} ${f.displayName || f.name || 'Player'} — ${rankFor(f.xp).name}\n`;
      });
    }

    if (!text) text = '👥 No friends or requests yet.';
    const opts = { parse_mode: 'Markdown' };
    if (buttons.length) opts.reply_markup = { inline_keyboard: buttons };
    bot.sendMessage(msg.chat.id, text, opts);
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
    if (!found) { snap = await db.collection('warMatches').where('__name__', '==', code).get(); if (!snap.empty) found = { id: snap.docs[0].id, data: snap.docs[0].data() }; }
    if (!found) return bot.sendMessage(msg.chat.id, `No lobby found with code \`${code}\``, { parse_mode: 'Markdown' });
    bot.sendMessage(msg.chat.id,
      `🎯 *Lobby found*\nGame: ${found.data.gameId}\nPlayers: ${(found.data.players || []).length}/${found.data.maxPlayers || 8}`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🚪 Join lobby', url: `${SITE}/games/lobby.html?match=${found.id}` }]] } });
  } catch (e) { console.error(e); }
});

bot.onText(/\/report\s+(.+)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    await db.collection('feedback').add({ uid: u.id, telegramId: msg.from.id, name: u.displayName || u.name, text: match[1].trim(), at: FieldValue.serverTimestamp() });
    bot.sendMessage(msg.chat.id, '✅ Report sent.');
  } catch (e) { console.error(e); }
});

bot.onText(/\/games/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, '🕹 *Choose a game*', { parse_mode: 'Markdown', reply_markup: gamesMenu() });
});

bot.onText(/\/tictactoe(?:\s+(easy|medium|hard))?/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const difficulty = match[1] || 'hard';
    newTtt(msg.from.id, msg.chat.id, difficulty);
    const m = await bot.sendMessage(msg.chat.id, `❌ *TicTacToe* (${difficulty})\n\nYou are *X*. Tap a square:`, { parse_mode: 'Markdown', reply_markup: boardKeyboard(games[msg.from.id].board) });
    games[msg.from.id].msgId = m.message_id;
  } catch (e) { console.error(e); }
});

bot.onText(/\/test(?:\s+(\S+))?/, async (msg, match) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const mode = (match[1] || 'both').toLowerCase();
  const u = await findUser(msg.from.id);

  if (mode === 'tg' || mode === 'both') {
    await sendTelegramToUser(u, `✅ Telegram test message for *${u.displayName || u.name}*\n\nIf you see this, Telegram works.`, { parse_mode: 'Markdown' });
  }
  if (mode === 'push' || mode === 'both') {
    if (!u.fcmToken) {
      bot.sendMessage(msg.chat.id, '⚠️ No FCM token. Open the website, click *Enable notifications*, then try again.', { parse_mode: 'Markdown' });
    } else {
      const ok = await sendPushToUser(u.id, '🔔 Push test', 'If you see this, web push works!');
      bot.sendMessage(msg.chat.id, ok ? '✅ Push sent. Check your browser.' : '❌ Push failed. Token may be stale — re-enable on the site.');
    }
  }
});

bot.onText(/\/help/, async (msg) => {
  bot.sendMessage(msg.chat.id,
    `🆘 *Zono Bot Help*\n\n*Account*\n/start — create account\n/profile — your stats\n/stats — detailed stats\n/link — link website account\n/notify on|off\n\n*Play*\n/play — open website\n/games — game menu\n/tictactoe — play in chat\n/invite CODE — join lobby\n\n*Social*\n/friends — friends & requests\n/leaderboard — top 10\n/daily — daily bonus\n\n*Testing*\n/test — test Telegram + push\n/test tg — Telegram only\n/test push — push only\n\n*Other*\n/report text\n/help`,
    { parse_mode: 'Markdown' });
});

/* ============================================================================
 *  Callback query
 * ============================================================================ */
bot.on('callback_query', async (q) => {
  try {
    const data = q.data || '';
    const userId = q.from.id;
    const chatId = q.message.chat.id;

    // Friend accept/reject
    if (data.startsWith('friend_accept:') || data.startsWith('friend_reject:')) {
      const [action, fid] = data.split(':');
      const friendshipRef = db.collection('friendships').doc(fid);
      const fSnap = await friendshipRef.get();
      if (!fSnap.exists) return bot.answerCallbackQuery(q.id, { text: 'Request no longer exists' });

      const fData = fSnap.data();
      const u = await findUser(userId);
      if (!u) return bot.answerCallbackQuery(q.id, { text: 'Account not linked' });

      if (fData.receiver !== u.id && fData.sender !== u.id) {
        return bot.answerCallbackQuery(q.id, { text: 'Not your request' });
      }

      if (action === 'friend_accept') {
        await friendshipRef.update({ status: 'accepted' });
        bot.answerCallbackQuery(q.id, { text: '✅ Friend accepted' });

        // Notify the sender
        const sender = await findUser(fData.sender);
        if (sender && sender.telegramId) {
          await sendTelegramToUser(sender, `✅ *${u.displayName || u.name}* accepted your friend request!`, { parse_mode: 'Markdown' });
        }
        if (sender) {
          await sendPushToUser(sender.id, '✅ Friend accepted', `${u.displayName || u.name} accepted your friend request`);
        }

        await bot.editMessageText(`✅ You and *${sender?.displayName || 'them'}* are now friends!`,
          { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown' });
      } else {
        await friendshipRef.update({ status: 'rejected' });
        bot.answerCallbackQuery(q.id, { text: '❌ Rejected' });
        await bot.editMessageText('❌ Friend request rejected.',
          { chat_id: chatId, message_id: q.message.message_id });
      }
      return;
    }

    // Menu
    if (data === 'do_start') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/start' }); }
    if (data === 'menu_main') { bot.answerCallbackQuery(q.id); return bot.editMessageText('📋 *Main Menu*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: mainMenu() }); }
    if (data === 'menu_profile') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/profile' }); }
    if (data === 'menu_lb') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/leaderboard' }); }
    if (data === 'menu_daily') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/daily' }); }
    if (data === 'menu_games') { bot.answerCallbackQuery(q.id); return bot.editMessageText('🕹 *Choose a game*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: gamesMenu() }); }
    if (data === 'menu_stats') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/stats' }); }
    if (data === 'menu_friends') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/friends' }); }
    if (data === 'menu_help') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/help' }); }
    if (data === 'menu_settings') {
      bot.answerCallbackQuery(q.id);
      const u = await findUser(userId);
      const notifOn = u?.notifications !== false;
      const fcmOn = !!u?.fcmToken;
      return bot.editMessageText('⚙️ *Settings*', {
        chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [
          [{ text: notifOn ? '🔔 Notifications: ON' : '🔕 Notifications: OFF', callback_data: notifOn ? 'set_notif_off' : 'set_notif_on' }],
          [{ text: fcmOn ? '📱 Push: connected' : '📱 Push: not set', url: `${SITE}` }],
          [{ text: '🔗 Link account', url: `${SITE}?tg=${userId}&link=1` }],
          [{ text: '⬅ Back', callback_data: 'menu_main' }],
        ]},
      });
    }
    if (data === 'set_notif_on' || data === 'set_notif_off') {
      const u = await findUser(userId);
      await db.collection('users').doc(u.id).set({ notifications: data === 'set_notif_on' }, { merge: true });
      bot.answerCallbackQuery(q.id, { text: 'Saved' });
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/menu' });
    }
    if (data === 'ttt_new') {
      bot.answerCallbackQuery(q.id);
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/tictactoe' });
    }

 // TicTacToe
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
          xp: FieldValue.increment(20), wins: FieldValue.increment(1),
          gamesPlayed: FieldValue.increment(1), lastGame: 'tictactoe',
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        const fresh = await findUser(userId);
        await bot.editMessageText(`🎉 *You won!* +20 XP.\nTotal: ${fmt(fresh.xp)} XP\n\nSend /tictactoe to play again.`, { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      if (boardFull(g.board)) {
        await bot.editMessageText('🤝 *Draw!* Send /tictactoe to try again.', { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }

      const botIdx = bestMove(g.board, g.difficulty || 'hard');
      g.board[botIdx] = 'O';
      if (checkWinner(g.board) === 'O') {
        await bot.editMessageText('🤖 *Bot won.* Send /tictactoe to retry.', { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      if (boardFull(g.board)) {
        await bot.editMessageText('🤝 *Draw!* Send /tictactoe to try again.', { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown' });
        delete games[userId];
        return;
      }
      await bot.editMessageText('Your turn — you are *X*', { chat_id: g.chatId, message_id: g.msgId, parse_mode: 'Markdown', reply_markup: boardKeyboard(g.board) });
    }
  } catch (e) { console.error('callback_query', e); try { bot.answerCallbackQuery(q.id); } catch (_) {} }
});

/* ============================================================================
 *  Presence — friend online notifications
 * ============================================================================ */
const onlineState = new Map();

db.collection('users').where('online', '==', true).onSnapshot(snap => {
  snap.docChanges().forEach(change => {
    if (change.type === 'added') {
      const uid = change.doc.id;
      if (onlineState.get(uid) === false) notifyFriendsOnline(uid, change.doc.data()).catch(() => {});
      onlineState.set(uid, true);
    } else if (change.type === 'removed') {
      onlineState.set(change.doc.id, false);
    }
  });
}, err => console.error('presence listener:', err.message));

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

    if (o.telegramId && o.notifications !== false) {
      bot.sendMessage(o.telegramId, `🟢 *${name}* just came online!\n\nTap to play: ${SITE}`, { parse_mode: 'Markdown' }).catch(() => {});
    }
    if (o.fcmToken && o.notifications !== false) {
      sendPushToUser(other, '🟢 Friend online', `${name} is now online on Zono!`).catch(() => {});
    }
  }
}

/* ============================================================================
 *  Admin
 * ============================================================================ */
function isAdmin(id) { return ADMIN_IDS.includes(id); }

bot.onText(/\/broadcast\s+(.+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Admin only');
  const text = match[1].trim();
  const snap = await db.collection('users').where('registered', '==', true).get();
  let tgSent = 0;
  for (const d of snap.docs) {
    const u = d.data();
    if (u.telegramId && u.notifications !== false) {
      try { await bot.sendMessage(u.telegramId, `📢 *Announcement*\n\n${text}`, { parse_mode: 'Markdown' }); tgSent++; } catch {}
    }
    if (u.fcmToken) sendPushToUser(d.id, '📢 Zono', text).catch(() => {});
  }
  bot.sendMessage(msg.chat.id, `📢 Sent to ${tgSent} Telegram users + all FCM`);
});

bot.onText(/\/give\s+(\S+)\s+(\d+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Admin only');
  const target = match[1], amount = parseInt(match[2], 10);
  const u = await findUser(target);
  if (!u) return bot.sendMessage(msg.chat.id, 'User not found');
  await db.collection('users').doc(u.id).set({ xp: FieldValue.increment(amount) }, { merge: true });
  bot.sendMessage(msg.chat.id, `✅ Gave ${amount} XP to ${u.displayName || u.name}`);
  await sendTelegramToUser(u, `🎁 You received *${amount} XP* from an admin!`, { parse_mode: 'Markdown' });
  await sendPushToUser(u.id, '🎁 Bonus XP', `You received ${amount} XP from an admin!`);
});

/* ============================================================================
 *  Startup
 * ============================================================================ */
if (!WEBHOOK_URL) {
  const server = app.listen(PORT, () => console.log(`✅ Zono Bot v2.2 running on port ${PORT}`));
  function shutdown(sig) {
    console.log(`\n${sig} received, shutting down…`);
    try { bot.stopPolling(); } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
} else {
  console.log(`✅ Zono Bot v2.2 running (webhook) on ${WEBHOOK_URL}`);
}
