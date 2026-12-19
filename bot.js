const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const admin = require('firebase-admin');

// ---- Firebase Admin init ----
admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   process.env.FIREBASE_PROJECT_ID || 'zonoco',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    // Render env vars keep "\n" as literal characters — turn them back into real newlines
    privateKey:  (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
  }),
});
const db = admin.firestore();

// ---- Telegram + Express ----
const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token, { polling: true });
const SITE = process.env.SITE || 'https://zono.onrender.com';
const SHARED_SECRET = process.env.SHARED_SECRET || '';

const app = express();
app.use(express.json());

// ---- Firestore helpers ----
// We store telegram users under users/tg_{chatId} so they never collide with website uids.
const tgKey = id => 'tg_' + id;

async function getUser(id) {
  try {
    const snap = await db.collection('users').doc(tgKey(id)).get();
    if (snap.exists) return snap.data();
    // Also check if the user already exists by firebaseUid link
    const q = await db.collection('users')
      .where('telegramId', '==', id).limit(1).get();
    if (!q.empty) return q.docs[0].data();
    return null;
  } catch (e) { console.error('getUser', e); return null; }
}

async function saveUser(id, data) {
  const ref = db.collection('users').doc(tgKey(id));
  await ref.set({ ...data, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
}

async function isRegistered(id) {
  const u = await getUser(id);
  return !!(u && u.registered);
}

function needRegister(chatId) {
  bot.sendMessage(chatId,
    '👋 You are not signed in yet.\nSend /start to create your Zono account first.');
}

// ---- Leaderboard from real Firestore xp ----
async function leaderboard() {
  const snap = await db.collection('users')
    .orderBy('xp', 'desc')
    .limit(10)
    .get();
  const rows = [];
  snap.forEach(d => {
    const u = d.data() || {};
    if ((u.xp || 0) <= 0) return;
    rows.push({
      name: u.displayName || u.name || 'Player',
      xp: u.xp || 0,
      wins: u.wins || 0,
    });
  });
  if (!rows.length) return '🏆 Leaderboard is empty. Be the first!';
  let text = '🏆 *Zono Leaderboard* (live from Firestore)\n\n';
  rows.forEach((r, i) => {
    const medal = ['🥇','🥈','🥉'][i] || `${i+1}.`;
    text += `${medal} ${r.name} — ${r.xp.toLocaleString()} XP · ${r.wins} wins\n`;
  });
  return text;
}

// ---- API for the website → bot ----
// Your website calls this after a match to credit a Telegram user.
app.post('/api/add-points', async (req, res) => {
  // Simple shared-secret check so randoms can't farm points
  if (SHARED_SECRET && req.headers['x-shared-secret'] !== SHARED_SECRET) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const { telegramId, points = 0, kills = 0, wins = 0, game } = req.body;
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  try {
    const u = await getUser(telegramId);
    if (!u) return res.json({ error: 'not_registered', message: 'User must /start the bot first' });

    await db.collection('users').doc(tgKey(telegramId)).set({
      xp:    admin.firestore.FieldValue.increment(points),
      wins:  admin.firestore.FieldValue.increment(wins || (game === 'warmode' || game === 'tictactoe' ? 1 : 0)),
      kills: admin.firestore.FieldValue.increment(kills),
      gamesPlayed: admin.firestore.FieldValue.increment(1),
      lastGame: game || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    const fresh = await getUser(telegramId);
    res.json({ success: true, totalXp: fresh.xp || 0 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server_error' });
  }
});

// Health check
app.get('/', (req, res) => res.send('Zono Bot live · Firestore connected ✅'));

// ---- Telegram commands ----
bot.onText(/\/start/, async (msg) => {
  const id = msg.from.id;
  let u = await getUser(id);
  const name = msg.from.first_name || 'Player';

  if (!u) {
    await saveUser(id, {
      telegramId: id,
      uid: tgKey(id),
      displayName: name,
      name,
      xp: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      gamesPlayed: 0,
      kills: 0,
      registered: true,
      online: true,
      lastSeen: admin.firestore.FieldValue.serverTimestamp(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    bot.sendMessage(msg.chat.id,
      `Welcome to *Zono*, ${name}! 🎮\n\nYour account is live.\n\n` +
      `*Play* – open the website\n*Profile* – your stats\n*Leaderboard* – top players\n*Daily* – free daily XP\n*TicTacToe* – play in chat`,
      { parse_mode: 'Markdown' });
  } else {
    await saveUser(id, {
      registered: true,
      displayName: name,
      name,
      online: true,
      lastSeen: admin.firestore.FieldValue.serverTimestamp(),
    });
    bot.sendMessage(msg.chat.id,
      `Welcome back, ${name}!\n\nSend /profile to see your live stats.`);
  }
});

bot.onText(/\/profile/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = await getUser(msg.from.id);
  bot.sendMessage(msg.chat.id,
    `👤 *${u.displayName || u.name}*\n` +
    `XP: ${(u.xp || 0).toLocaleString()}\n` +
    `Wins: ${u.wins || 0}\n` +
    `Matches: ${u.gamesPlayed || 0}\n` +
    `War kills: ${u.kills || 0}`,
    { parse_mode: 'Markdown' });
});

bot.onText(/\/leaderboard/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const text = await leaderboard();
  bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
});

bot.onText(/\/daily/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = await getUser(msg.from.id);
  const today = new Date().toDateString();
  if (u.lastDaily === today) {
    return bot.sendMessage(msg.chat.id, '⏳ Already claimed today. Come back tomorrow.');
  }
  await saveUser(msg.from.id, {
    xp: admin.firestore.FieldValue.increment(50),
    lastDaily: today,
  });
  const fresh = await getUser(msg.from.id);
  bot.sendMessage(msg.chat.id, `🎁 Daily bonus: +50 XP.\nTotal: ${(fresh.xp || 0).toLocaleString()} XP`);
});

bot.onText(/\/play/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}`;
  bot.sendMessage(msg.chat.id, `🎮 Open Zono:\n${url}`, {
    reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url }]] }
  });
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

// ---- TicTacToe in chat ----
let games = {};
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
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  games[msg.chat.id] = Array(9).fill('');
  bot.sendMessage(msg.chat.id, '❌ TicTacToe — you are X. Tap a square:',
    { reply_markup: boardKeyboard(games[msg.chat.id]) });
});

bot.on('callback_query', async (q) => {
  if (!q.data.startsWith('ttt_')) return;
  const chatId = q.message.chat.id;
  if (!games[chatId]) return bot.answerCallbackQuery(q.id);
  const idx = parseInt(q.data.split('_')[1], 10);
  const board = games[chatId];
  if (board[idx] !== '') return bot.answerCallbackQuery(q.id, { text: 'Taken' });

  board[idx] = 'X';
  if (checkWin(board, 'X')) {
    await saveUser(q.from.id, {
      xp: admin.firestore.FieldValue.increment(20),
      wins: admin.firestore.FieldValue.increment(1),
      gamesPlayed: admin.firestore.FieldValue.increment(1),
    });
    const u = await getUser(q.from.id);
    bot.editMessageText(
      `🎉 You won! +20 XP. Total: ${(u.xp || 0).toLocaleString()} XP\nSend /tictactoe to play again.`,
      { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  const empty = board.map((v, i) => v === '' ? i : -1).filter(i => i !== -1);
  if (!empty.length) {
    bot.editMessageText('🤝 Draw! Send /tictactoe to try again.',
      { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  const botMove = empty[Math.floor(Math.random() * empty.length)];
  board[botMove] = 'O';
  if (checkWin(board, 'O')) {
    bot.editMessageText('🤖 Bot won. Send /tictactoe to retry.',
      { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  bot.editMessageText('Your turn — you are X',
    { chat_id: chatId, message_id: q.message.message_id, reply_markup: boardKeyboard(board) });
  bot.answerCallbackQuery(q.id);
});

// ---- Start HTTP server ----
app.listen(process.env.PORT || 3000, () => console.log('Zono Bot + Firestore running ✅'));