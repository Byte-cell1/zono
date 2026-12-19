const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const express = require('express');

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token, { polling: true });
const SITE = 'https://zono.onrender.com';
const app = express();
app.use(express.json());

let db = {};
if (fs.existsSync('scores.json')) {
  try { db = JSON.parse(fs.readFileSync('scores.json')); } catch(e) { db = {}; }
}
function save() { fs.writeFileSync('scores.json', JSON.stringify(db)); }
function isRegistered(id) { return db[id] && db[id].registered === true; }
function needRegister(chatId) {
  bot.sendMessage(chatId, 'You are not registered yet.\nSend /start to create your Zono account first.');
}

// --- WEBSITE TO BOT CONNECTION (REAL) ---
// Your website can call this to add points
// POST https://your-bot-url/api/add-points { userId, points, game, kills }
app.post('/api/add-points', (req, res) => {
  const { userId, points, game, kills } = req.body;
  if (!db[userId]) return res.json({ error: 'user not found' });
  db[userId].points += (points || 0);
  if (kills) db[userId].kills += kills;
  if (game === 'warmode') db[userId].wins += 1;
  save();
  res.json({ success: true, total: db[userId].points });
});
app.get('/', (req, res) => res.send('Zono Bot is live'));
app.listen(process.env.PORT || 3000);

// --- START ---
bot.onText(/\/start/, (msg) => {
  const id = msg.from.id;
  if (!db[id]) {
    db[id] = { name: msg.from.first_name, points: 0, wins: 0, kills: 0, registered: true, lastDaily: null };
    save();
    bot.sendMessage(msg.chat.id, `Welcome to Zono, ${msg.from.first_name}.\n\nAccount created. Your ID is: ${id}\nKeep this ID - your website uses it to sync scores.\n\n/play - Play on website\n/profile - Your stats\n/leaderboard - Top players\n/daily - Daily bonus\n/tictactoe - Play REAL TicTacToe now`);
  } else {
    db[id].registered = true; save();
    bot.sendMessage(msg.chat.id, `Welcome back, ${msg.from.first_name}.\nYour ID: ${id}\nSend /profile to see stats.`);
  }
});

bot.onText(/\/profile/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = db[msg.from.id];
  bot.sendMessage(msg.chat.id, `Profile: ${u.name}\nID: ${msg.from.id}\nPoints: ${u.points}\nWins: ${u.wins}\nWar Kills: ${u.kills}`);
});

bot.onText(/\/leaderboard/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  let top = Object.values(db).filter(u => u.registered).sort((a,b) => b.points - a.points).slice(0,10);
  let text = 'Zono Leaderboard\n\n';
  top.forEach((u,i) => text += `${i+1}. ${u.name} - ${u.points} pts\n`);
  bot.sendMessage(msg.chat.id, text || 'No players yet.');
});

bot.onText(/\/daily/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = db[msg.from.id];
  const today = new Date().toDateString();
  if (u.lastDaily === today) return bot.sendMessage(msg.chat.id, 'Already claimed today. Come back tomorrow.');
  u.points += 50; u.lastDaily = today; save();
  bot.sendMessage(msg.chat.id, `Daily bonus: +50 points. Total: ${u.points}`);
});

bot.onText(/\/play/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Play Zono:\n${SITE}?tg=${msg.from.id}`, {
    reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url: `${SITE}?tg=${msg.from.id}` }]] }
  });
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

bot.onText(/\/tictactoe/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const chatId = msg.chat.id;
  games[chatId] = Array(9).fill('');
  bot.sendMessage(chatId, 'TicTacToe - You are X. Your turn:', { reply_markup: boardKeyboard(games[chatId]) });
});

bot.on('callback_query', (q) => {
  if (!q.data.startsWith('ttt_')) return;
  const chatId = q.message.chat.id;
  if (!games[chatId]) return;
  const idx = parseInt(q.data.split('_')[1]);
  let board = games[chatId];
  if (board[idx] !== '') return bot.answerCallbackQuery(q.id, { text: 'Already taken' });
  board[idx] = 'X';
  if (checkWin(board, 'X')) {
    db[q.from.id].points += 20; db[q.from.id].wins += 1; save();
    bot.editMessageText(`You won! +20 points. Total: ${db[q.from.id].points}\nSend /tictactoe to play again.`, { chat_id: chatId, message_id: q.message.message_id });
    delete games[chatId];
    return bot.answerCallbackQuery(q.id);
  }
  // Bot move - simple AI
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

console.log('Zono Bot Advanced is running...');