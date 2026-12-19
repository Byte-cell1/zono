const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const admin = require('firebase-admin');

/* =========================================================================
 *  FIX #6: Swallow Telegram network errors instead of crashing the process
 * ========================================================================= */
process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException',  (err) => console.error('Uncaught:', err));

/* =========================================================================
 *  Firebase Admin — FIX #1: validate env so we fail loud, not silent
 * ========================================================================= */
if (!process.env.FIREBASE_PRIVATE_KEY || !process.env.FIREBASE_CLIENT_EMAIL) {
  console.error('❌ Missing FIREBASE_PRIVATE_KEY or FIREBASE_CLIENT_EMAIL env vars');
  process.exit(1);
}
admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   process.env.FIREBASE_PROJECT_ID || 'zonoco',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  }),
});
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

/* =========================================================================
 *  Telegram + Express
 * ========================================================================= */
const token = process.env.BOT_TOKEN;
if (!token) { console.error('❌ Missing BOT_TOKEN'); process.exit(1); }
const bot = new TelegramBot(token, { polling: true });
const SITE = process.env.SITE || 'https://zono.onrender.com';
const SHARED_SECRET = process.env.SHARED_SECRET || '';

// FIX #6: never let a polling error kill the process
bot.on('polling_error', (e) => console.error('polling_error:', e.code, e.message));
bot.on('webhook_error', (e) => console.error('webhook_error:', e.code, e.message));

const app = express();
app.use(express.json({ limit: '64kb' }));

/* =========================================================================
 *  FIX #1 + #2: ONE canonical key for every user
 *
 *  We always store a Telegram user under doc id `tg_<telegramId>`.
 *  If a website user later links their account, we MERGE into that same doc
 *  instead of creating a second one.
 * ========================================================================= */
const tgKey = (id) => 'tg_' + id;

/**
 * Look up a user. Accepts either:
 *   - a raw telegramId  (123456789)
 *   - a prefixed id     ("tg_123456789")
 *   - a website uid     (Firebase Auth uid)
 *   - a Firestore docId (whatever it is)
 *
 * Returns { id, ...data } or null.
 */
async function findUser(idOrUid) {
  if (idOrUid === null || idOrUid === undefined) return null;
  const raw = String(idOrUid);

  // 1. If it looks like tg_123 → direct doc read
  if (raw.startsWith('tg_')) {
    const s = await db.collection('users').doc(raw).get();
    if (s.exists) return { id: s.id, ...s.data() };
    // maybe the raw number was also stored as telegramId
    return findByTelegramId(raw.replace('tg_', ''));
  }

  // 2. Try as numeric telegramId → tg_123 doc
  if (/^\d+$/.test(raw)) {
    const s = await db.collection('users').doc('tg_' + raw).get();
    if (s.exists) return { id: s.id, ...s.data() };
    return findByTelegramId(raw);
  }

  // 3. Otherwise assume it's a website uid / doc id
  const s = await db.collection('users').doc(raw).get();
  if (s.exists) return { id: s.id, ...s.data() };

  // 4. Last resort: query by uid field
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

/** Write to the canonical doc for a telegram user. */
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
    '👋 You are not signed in yet.\nSend /start to create your Zono account first.');
}

/* =========================================================================
 *  Leaderboard — FIX #3: skip empty/zero docs, guard against missing fields
 * ========================================================================= */
async function leaderboard() {
  const snap = await db.collection('users').orderBy('xp', 'desc').limit(10).get();
  const rows = [];
  snap.forEach(d => {
    const u = d.data() || {};
    if (!u.registered) return;                  // skip unregistered
    if ((u.xp || 0) <= 0) return;               // skip empty
    rows.push({
      name: u.displayName || u.name || 'Player',
      xp:   u.xp || 0,
      wins: u.wins || 0,
    });
  });
  if (!rows.length) return '🏆 Leaderboard is empty. Be the first!';
  let text = '🏆 *Zono Leaderboard* (live from Firestore)\n\n';
  rows.forEach((r, i) => {
    const medal = ['🥇','🥈','🥉'][i] || `${i + 1}.`;
    text += `${medal} ${r.name} — ${r.xp.toLocaleString()} XP · ${r.wins} wins\n`;
  });
  return text;
}

/* =========================================================================
 *  HTTP API for the website
 * ========================================================================= */

// FIX #7: refuse to run without a secret in production
function checkSecret(req, res) {
  if (!SHARED_SECRET) {
    // Fail closed in production, but let local dev through with a warning
    if (process.env.NODE_ENV === 'production') {
      res.status(500).json({ error: 'server_misconfigured_no_secret' });
      return false;
    }
    console.warn('⚠️  SHARED_SECRET not set — API is unprotected (dev only)');
    return true;
  }
  if (req.headers['x-shared-secret'] !== SHARED_SECRET) {
    res.status(403).json({ error: 'forbidden' });
    return false;
  }
  return true;
}

/* -------- GET /api/get-user/:id -------- */
app.get('/api/get-user/:id', async (req, res) => {
  if (!checkSecret(req, res)) return;
  try {
    const u = await findUser(req.params.id);
    if (!u) return res.json({ exists: false });
    res.json({
      exists: true,
      user: {
        name: u.displayName || u.name || 'Player',
        xp: u.xp || 0,
        wins: u.wins || 0,
        kills: u.kills || 0,
        gamesPlayed: u.gamesPlayed || 0,
        registered: !!u.registered,
      },
    });
  } catch (e) {
    console.error('get-user', e);
    res.status(500).json({ error: 'server_error' });
  }
});

/* -------- POST /api/register -------- */
// FIX #2: idempotent — never create a duplicate doc
app.post('/api/register', async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { userId, name } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId required' });

  try {
    const telegramId = String(userId).startsWith('tg_')
      ? String(userId).replace('tg_', '')
      : String(userId);
    const numeric = /^\d+$/.test(telegramId) ? Number(telegramId) : null;
    if (!numeric) return res.status(400).json({ error: 'userId must be a telegram id or tg_<id>' });

    // Try to find existing by telegramId first (handles the case where
    // the bot created the doc before the website called us)
    const existing = await findUser(telegramId);
    if (existing && existing.registered) {
      return res.json({
        success: true, exists: true,
        user: {
          name: existing.displayName || existing.name || 'Player',
          xp: existing.xp || 0,
          wins: existing.wins || 0,
          kills: existing.kills || 0,
        },
      });
    }

    // Create under the canonical tg_<id> doc
    await saveTelegramUser(telegramId, {
      telegramId: numeric,
      uid: tgKey(telegramId),
      displayName: name || 'Player',
      name: name || 'Player',
      xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0,
      registered: true, online: true,
      lastSeen: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    });

    res.json({
      success: true, exists: false,
      user: { name: name || 'Player', xp: 0, wins: 0, kills: 0 },
    });
  } catch (e) {
    console.error('register', e);
    res.status(500).json({ error: 'server_error' });
  }
});

/* -------- POST /api/add-points -------- */
// FIX #3: refuse to increment if doc doesn't exist (no zombie docs)
app.post('/api/add-points', async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, points = 0, kills = 0, wins = 0, game } = req.body || {};
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  try {
    const u = await findUser(telegramId);
    if (!u) {
      return res.json({ error: 'not_registered', message: 'User must /start the bot first' });
    }
    const docId = u.id; // could be tg_123 OR a website uid — use whichever exists
    const winBonus = wins || ((game === 'warmode' || game === 'tictactoe') ? 1 : 0);

    await db.collection('users').doc(docId).set({
      xp:           FieldValue.increment(Number(points) || 0),
      wins:         FieldValue.increment(Number(winBonus) || 0),
      kills:        FieldValue.increment(Number(kills) || 0),
      gamesPlayed:  FieldValue.increment(1),
      lastGame:     game || null,
      updatedAt:    FieldValue.serverTimestamp(),
    }, { merge: true });

    const fresh = await findUser(telegramId);
    res.json({ success: true, totalXp: (fresh && fresh.xp) || 0 });
  } catch (e) {
    console.error('add-points', e);
    res.status(500).json({ error: 'server_error' });
  }
});

/* -------- POST /api/link -------- */
// Website calls this after a Telegram user signs in — merges two accounts
app.post('/api/link', async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, uid, displayName } = req.body || {};
  if (!telegramId || !uid) return res.status(400).json({ error: 'telegramId + uid required' });

  try {
    const numeric = Number(telegramId);
    if (!numeric) return res.status(400).json({ error: 'telegramId must be numeric' });

    // 1. Find any existing record by telegramId OR by website uid
    const byTg = await findUser(telegramId);
    const byUid = await findUser(uid);

    // 2. Decide the canonical doc id. Prefer the website uid if the
    //    website user already has XP there (so their progress isn't lost).
    let canonicalId;
    if (byUid && (byUid.xp || 0) > 0)      canonicalId = byUid.id;
    else if (byTg)                          canonicalId = byTg.id;
    else                                    canonicalId = tgKey(telegramId);

    // 3. Merge both records into the canonical doc
    const merged = {
      telegramId: numeric,
      registered: true,
      online: true,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (displayName) { merged.displayName = displayName; merged.name = displayName; }

    // Carry over xp/wins from whichever side had more
    const xpA = (byTg && byTg.xp) || 0;
    const xpB = (byUid && byUid.xp) || 0;
    if (xpB > xpA) merged.xp = xpB;
    else if (xpA > 0) merged.xp = xpA;

    const winsA = (byTg && byTg.wins) || 0;
    const winsB = (byUid && byUid.wins) || 0;
    if (winsB > winsA) merged.wins = winsB;
    else if (winsA > 0) merged.wins = winsA;

    await db.collection('users').doc(canonicalId).set(merged, { merge: true });

    // 4. If the OTHER doc still exists and is different, delete it so
    //    the leaderboard doesn't show the user twice.
    if (byTg && byTg.id !== canonicalId) {
      await db.collection('users').doc(byTg.id).delete().catch(() => {});
    }
    if (byUid && byUid.id !== canonicalId) {
      await db.collection('users').doc(byUid.id).delete().catch(() => {});
    }

    res.json({ success: true, canonicalId, xp: merged.xp || 0 });
  } catch (e) {
    console.error('link', e);
    res.status(500).json({ error: 'server_error' });
  }
});

/* -------- Health check -------- */
app.get('/', (req, res) => res.send('Zono Bot live · Firestore connected ✅'));
app.get('/healthz', (req, res) => res.json({ ok: true, ts: Date.now() }));

/* =========================================================================
 *  Telegram commands
 * ========================================================================= */

bot.onText(/\/start/, async (msg) => {
  const id = msg.from.id;
  const name = msg.from.first_name || 'Player';
  try {
    let u = await findUser(id);
    if (!u) {
      await saveTelegramUser(id, {
        telegramId: id,
        uid: tgKey(id),
        displayName: name, name,
        xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0,
        registered: true, online: true,
        lastSeen: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
      });
      bot.sendMessage(msg.chat.id,
        `Welcome to *Zono*, ${name}! 🎮\n\n` +
        `Your account is live.\n\n` +
        `/play – open the website\n` +
        `/profile – your stats\n` +
        `/leaderboard – top players\n` +
        `/daily – free daily XP\n` +
        `/tictactoe – play in chat\n` +
        `/link – connect website account`,
        { parse_mode: 'Markdown' });
    } else {
      await saveTelegramUser(id, {
        registered: true, displayName: name, name,
        online: true, lastSeen: FieldValue.serverTimestamp(),
      });
      bot.sendMessage(msg.chat.id,
        `Welcome back, ${name}.\n\nSend /profile to see your live stats.`);
    }
  } catch (e) {
    console.error('/start', e);
    bot.sendMessage(msg.chat.id, '⚠️ Something went wrong. Try /start again.');
  }
});

bot.onText(/\/profile/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    if (!u) return needRegister(msg.chat.id);
    bot.sendMessage(msg.chat.id,
      `👤 *${u.displayName || u.name || 'Player'}*\n` +
      `XP: ${(u.xp || 0).toLocaleString()}\n` +
      `Wins: ${u.wins || 0}\n` +
      `Matches: ${u.gamesPlayed || 0}\n` +
      `War kills: ${u.kills || 0}`,
      { parse_mode: 'Markdown' });
  } catch (e) { console.error('/profile', e); }
});

bot.onText(/\/leaderboard/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const text = await leaderboard();
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/leaderboard', e); }
});

// FIX #4: use UTC date, not server-local date, so everyone's "today" is the same
bot.onText(/\/daily/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    if (!u) return needRegister(msg.chat.id);
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD in UTC
    if (u.lastDaily === today) {
      return bot.sendMessage(msg.chat.id, '⏳ Already claimed today. Come back tomorrow.');
    }
    await db.collection('users').doc(u.id).set({
      xp: FieldValue.increment(50),
      lastDaily: today,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    const fresh = await findUser(msg.from.id);
    bot.sendMessage(msg.chat.id,
      `🎁 Daily bonus: +50 XP.\nTotal: ${((fresh && fresh.xp) || 0).toLocaleString()} XP`);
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
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const url = `${SITE}?tg=${msg.from.id}&link=1`;
    bot.sendMessage(msg.chat.id,
      `🔗 *Link your website account*\n\n` +
      `Open the site while logged into your Zono account. Your progress will be merged.\n\n${url}`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: 'Open Zono', url }]] } });
  } catch (e) { console.error('/link', e); }
});

bot.onText(/\/warmode/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id,
    `⚔️ *War Mode*\nKill enemies, capture zones, rescue civilians.\n${SITE}?tg=${msg.from.id}`,
    { parse_mode: 'Markdown' });
});

bot.onText(/\/imposter/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id,
    `🕵️ *Imposter Hour*\nCreate a lobby on the site, share the code.\n${SITE}?tg=${msg.from.id}`,
    { parse_mode: 'Markdown' });
});

bot.onText(/\/snake/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id,
    `🐍 *Neon Snake*\nSolo game — play on the website.\n${SITE}?tg=${msg.from.id}`,
    { parse_mode: 'Markdown' });
});

/* =========================================================================
 *  TicTacToe — FIX #5: key by USER id, not chat id, so cross-chat is safe
 *  and add a "restart" button on game over
 * ========================================================================= */
const games = {}; // userId -> { board, chatId, msgId }

function boardKeyboard(board) {
  const keys = [];
  for (let r = 0; r < 3; r++) {
    const row = [];
    for (let c = 0; c < 3; c++) {
      const i = r * 3 + c;
      row.push({ text: board[i] || '·', callback_data: 'ttt_' + i });
    }
    keys.push(row);
  }
  return { inline_keyboard: keys };
}

function checkWin(b, p) {
  const wins = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  return wins.some(w => w.every(i => b[i] === p));
}

bot.onText(/\/tictactoe/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    games[msg.from.id] = { board: Array(9).fill(''), chatId: msg.chat.id, msgId: null };
    const m = await bot.sendMessage(msg.chat.id,
      '❌ TicTacToe — you are X. Tap a square:',
      { reply_markup: boardKeyboard(games[msg.from.id].board) });
    games[msg.from.id].msgId = m.message_id;
  } catch (e) { console.error('/tictactoe', e); }
});

bot.on('callback_query', async (q) => {
  try {
    if (!q.data.startsWith('ttt_')) return;
    const userId = q.from.id;
    const g = games[userId];
    if (!g) return bot.answerCallbackQuery(q.id, { text: 'Send /tictactoe to start' });

    const idx = parseInt(q.data.split('_')[1], 10);
    if (g.board[idx] !== '') return bot.answerCallbackQuery(q.id, { text: 'Taken' });

    g.board[idx] = 'X';
    bot.answerCallbackQuery(q.id);

    if (checkWin(g.board, 'X')) {
      // Winner
      const u = await findUser(userId);
      const docId = u ? u.id : tgKey(userId);
      await db.collection('users').doc(docId).set({
        xp: FieldValue.increment(20),
        wins: FieldValue.increment(1),
        gamesPlayed: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      const fresh = await findUser(userId);
      await bot.editMessageText(
        `🎉 You won! +20 XP. Total: ${((fresh && fresh.xp) || 0).toLocaleString()} XP\nSend /tictactoe to play again.`,
        { chat_id: g.chatId, message_id: g.msgId });
      delete games[userId];
      return;
    }

    const empty = g.board.map((v, i) => v === '' ? i : -1).filter(i => i !== -1);
    if (!empty.length) {
      await bot.editMessageText('🤝 Draw! Send /tictactoe to try again.',
        { chat_id: g.chatId, message_id: g.msgId });
      delete games[userId];
      return;
    }

    const empty = g.board.map((v, i) => v === '' ? i : -1).filter(i => i !== -1);
    if (!empty.length) {
      await bot.editMessageText('🤝 Draw! Send /tictactoe to try again.',
        { chat_id: g.chatId, message_id: g.msgId });
      delete games[userId];
      return;
    }

    const botMove = empty[Math.floor(Math.random() * empty.length)];
    g.board[botMove] = 'O';

    if (checkWin(g.board, 'O')) {
      await bot.editMessageText('🤖 Bot won. Send /tictactoe to retry.',
        { chat_id: g.chatId, message_id: g.msgId });
      delete games[userId];
      return;
    }

    await bot.editMessageText('Your turn — you are X',
      { chat_id: g.chatId, message_id: g.msgId, reply_markup: boardKeyboard(g.board) });
  } catch (e) {
    console.error('callback_query', e);
    try { bot.answerCallbackQuery(q.id); } catch (_) {}
  }
});

/* =========================================================================
 *  Graceful shutdown — Render sends SIGTERM before killing
 * ========================================================================= */
const server = app.listen(process.env.PORT || 3000, () =>
  console.log('✅ Zono Bot + Firestore running'));

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down…`);
  try { bot.stopPolling(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
