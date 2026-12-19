const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');

const token = process.env.BOT_TOKEN;
const bot = new TelegramBot(token, { polling: true });
const SITE = 'https://zono.onrender.com';

let db = {};
if (fs.existsSync('scores.json')) {
  try { db = JSON.parse(fs.readFileSync('scores.json')); } catch(e) { db = {}; }
}
function save() { fs.writeFileSync('scores.json', JSON.stringify(db)); }

// Check if user is registered
function isRegistered(id) {
  return db[id] && db[id].registered === true;
}

function needRegister(chatId) {
  bot.sendMessage(chatId, 'You are not registered yet.\n\nPlease send /start to create your Zono account first.');
}

// START - Register
bot.onText(/\/start/, (msg) => {
  const id = msg.from.id;
  const name = msg.from.first_name;

  if (!db[id]) {
    db[id] = { name: name, points: 0, wins: 0, kills: 0, registered: true, createdAt: new Date().toISOString() };
    save();
    bot.sendMessage(msg.chat.id, `Welcome to Zono, ${name}.\n\nYour account has been created.\n\nCommands:\n/play - Play on website\n/profile - Your stats\n/leaderboard - Top players\n/daily - Claim daily bonus\n/snake - Snake game info\n/tictactoe - TicTacToe info\n/warmode - War Mode info\n/imposter - Imposter info`);
  } else {
    db[id].registered = true;
    db[id].name = name;
    save();
    bot.sendMessage(msg.chat.id, `Welcome back, ${name}.\n\nYour account is already active.\nSend /profile to see your stats.`);
  }
});

// PLAY
bot.onText(/\/play/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Play Zono here:\n${SITE}`, {
    reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url: SITE }]] }
  });
});

// PROFILE
bot.onText(/\/profile/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = db[msg.from.id];
  bot.sendMessage(msg.chat.id, `Profile: ${u.name}\n\nPoints: ${u.points}\nWins: ${u.wins}\nWar Kills: ${u.kills}`);
});

// LEADERBOARD
bot.onText(/\/leaderboard/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  let top = Object.values(db).filter(u => u.registered).sort((a,b) => b.points - a.points).slice(0,10);
  let text = 'Zono Leaderboard\n\n';
  if (!top.length) text += 'No players yet.';
  top.forEach((u, i) => { text += `${i+1}. ${u.name} - ${u.points} pts\n`; });
  bot.sendMessage(msg.chat.id, text);
});

// DAILY
bot.onText(/\/daily/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = db[msg.from.id];
  const today = new Date().toDateString();
  if (u.lastDaily === today) {
    return bot.sendMessage(msg.chat.id, 'You already claimed your daily bonus today. Come back tomorrow.');
  }
  u.points += 50;
  u.lastDaily = today;
  save();
  bot.sendMessage(msg.chat.id, `Daily bonus claimed: +50 points.\nTotal points: ${u.points}`);
});

// OTHER GAMES - also protected
bot.onText(/\/warmode/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `War Mode\nKill enemies, capture places, rescue civilians.\nPlay: ${SITE}`);
});

bot.onText(/\/imposter/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Imposter Mode\nCreate a lobby on the website and share the code with friends.\nPlay: ${SITE}`);
});

bot.onText(/\/snake/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `Snake Game\nPlay Snake on the website to earn points.\nPlay: ${SITE}`);
});

bot.onText(/\/tictactoe/, (msg) => {
  if (!isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  bot.sendMessage(msg.chat.id, `TicTacToe\nPlay against a friend on the website.\nPlay: ${SITE}`);
});

console.log('Zono Bot is running...');