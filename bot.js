const TelegramBot = require('node-telegram-bot-api');
const express = require('express');

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token, { polling: true });
const SITE = 'https://zono.onrender.com';
const app = express();
app.use(express.json());

// YOUR REAL FIREBASE - already set
const FIREBASE_URL = (process.env.FIREBASE_URL || 'https://zonoco-default-rtdb.firebaseio.com').replace(/\/$/, '');

// --- Firebase helpers ---
async function getUser(id) {
  try {
    const res = await fetch(`${FIREBASE_URL}/users/${id}.json`);
    return await res.json();
  } catch(e) { return null; }
}
async function saveUser(id, data) {
  await fetch(`${FIREBASE_URL}/users/${id}.json`, {
    method: 'PUT',
    body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json' }
  });
}
async function getAllUsers() {
  try {
    const res = await fetch(`${FIREBASE_URL}/users.json`);
    return await res.json() || {};
  } catch(e) { return {}; }
}
async function isRegistered(id) {
  const u = await getUser(id);
  return u && u.registered === true;
}
async function needRegister(chatId) {
  bot.sendMessage(chatId, 'You are not signed in.\nSend /start to create your Zono account first.');
}

// --- Website -> Bot API (for your HTML website) ---
app.post('/api/add-points', async (req, res) => {
  const { userId, points, kills, game } = req.body;
  let u = await getUser(userId);
  if (!u) return res.json({ error: 'user not found, user must /start first' });
  u.points = (u.points || 0) + (points || 0);
  u.kills = (u.kills || 0) + (kills || 0);
  if (game === 'warmode' || game === 'tictactoe') u.wins = (u.wins || 0) + 1;
  await saveUser(userId, u);
  res.json({ success: true, total: u.points });
});
app.get('/', (req, res) => res.send('Zono Bot Live + Firebase'));
app.listen(process.env.PORT || 3000);

// --- START = SIGN IN ---
bot.onText(/\/start/, async (msg) => {
  const id = msg.from.id;
  let u = await getUser(id);
  if (!u) {
    u = { name: msg.from.first_name, points: 0, wins: 0, kills: 0, registered: true, lastDaily: null, createdAt: new Date().toISOString() };
    await saveUser(id, u);
    bot.sendMessage(msg.chat.id, `Welcome to Zono, ${msg.from.first_name}.\n\nAccount created and saved to Firebase.\nYour ID: ${id}\n\n/play - Play on website\n/profile - Your stats\n/leaderboard - Top players\n/daily - Daily bonus\n/tictactoe - Play real TicTacToe\n/warmode - War Mode info\n/imposter - Imposter info\n/snake - Snake info`);
  } else {
    u.registered = true;
    u.name = msg.from.first_name;
    await saveUser(id, u);
    bot.sendMessage(msg.chat.id, `Welcome back, ${msg.from.first_name}.\nYour ID: ${id}\nSend /profile to see real stats from Firebase.`);
  }
});

// --- PROFILE ---
bot.onText(/\/profile/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = await getUser(msg.from.id);
  bot.sendMessage(msg.chat.id, `Profile: ${u.name}\nID: ${msg.from.id}\nPoints: ${u.points}\nWins: ${u.wins}\nWar Kills: ${u.kills}\n\nData from Firebase - REAL`);
});

// --- LEADERBOARD (REAL FIREBASE) ---
bot.onText(/\/leaderboard/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const all = await getAllUsers();
  let top = Object.entries(all)
    .filter(([id, u]) => u && u.registered)
    .sort((a,b) => (b[1].points||0) - (a[1].points||0))
    .slice(0,10);
  let text = 'Zono Leaderboard - REAL Firebase Data\n\n';
  if (!top.length) text += 'No players yet.';
  top.forEach(([id, u], i) => { text += `${i+1}. ${u.name} - ${u.points} pts\n`; });
  bot.sendMessage(msg.chat.id, text);
});

// --- DAILY ---
bot.onText(/\/daily/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  let u = await getUser(msg.from.id);
  const today = new Date().toDateString();
  if (u.lastDaily === today) return bot.sendMessage(msg.chat.id, 'Already claimed today. Come back tomorrow.');
  u.points += 50; u.lastDaily = today;
  await saveUser(msg.from.id, u);
  bot.sendMessage(msg.chat.id, `Daily bonus: +50 points. Total: ${u.points}`);
});

// --- PLAY ---
bot.onText(/\/play/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Play Zono:\n${SITE}?tg=${msg.from.id}`, {
    reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url: `${SITE}?tg=${msg.from.id}` }]] }
  });
});

// --- GAME INFO (ALL PROTECTED) ---
bot.onText(/\/warmode/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `War Mode\nKill enemies, capture places, rescue civilians.\nPlay: ${SITE}?tg=${msg.from.id}`);
});
bot.onText(/\/imposter/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Imposter Mode\nCreate a lobby on the website and share the code with friends.\nPlay: ${SITE}?tg=${msg.from.id}`);
});
bot.onText(/\/snake/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Snake Game\nPlay Snake on the website to earn points.\nPlay: ${SITE}?tg=${msg.from.id}`);
});

// --- REAL TICTACTOE ---
let games = {};
function boardKeyboard(board) {
  let keys = [];
  for (let r=0; r<3; r++) {
    let row = [];
    for (let c=0; c<3; c++) {
      let i = r*3+c;
      row.push({ text: board[i] || ' ', callback_data: 'ttt_' + i });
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
  bot.sendMessage(msg.chat.id, 'TicTacToe - You are X. Tap a square:', { reply_markup: boardKeyboard(games[msg.chat.id]) });
});

bot.on('callback_query', async (q) => {
  if (!q.data.startsWith('ttt_')) return;
  const chatId = q.message.chat.id;
  if (!games[chatId]) return;
  const idx = parseInt(q.data.split('_')[1]);
  let board = games[chatId];
  if (board[idx] !== '') return bot.answerCallbackQuery(q.id, { text: 'Already taken' });
  board[idx] = 'X';
  if (checkWin(board, 'X')) {
    let u = await getUser(q.from.id);
    u.points += 20; u.wins += 1;
    await saveUser(q.from.id, u);
    bot.editMessageText(`You won! +20 points saved to Firebase. Total: ${u.points}\nSend /tictactoe to play again.`, { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  let empty = board.map((v,i) => v==='' ? i : -1).filter(i=>i!==-1);
  if (!empty.length) {
    bot.editMessageText('Draw! Send /tictactoe to play again.', { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  let botMove = empty[Math.floor(Math.random()*empty.length)];
  board[botMove] = 'O';
  if (checkWin(board, 'O')) {
    bot.editMessageText('Bot won. Send /tictactoe to try again.', { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  bot.editMessageText('Your turn - You are X', { chat_id: chatId, message_id: q.message.message_id, reply_markup: boardKeyboard(board) });
  bot.answerCallbackQuery(q.id);
});

console.log('Zono Bot + Firebase is running...');