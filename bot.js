const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');

const token = process.env.BOT_TOKEN; // you will paste token in Render, NOT here
const bot = new TelegramBot(token, { polling: true });

const SITE = 'https://zono.onrender.com';

let db = {};
if (fs.existsSync('scores.json')) {
  db = JSON.parse(fs.readFileSync('scores.json'));
}
function save() { fs.writeFileSync('scores.json', JSON.stringify(db)); }
function getUser(id, name) {
  if (!db[id]) db[id] = { name: name, points: 0, wins: 0, kills: 0 };
  return db[id];
}

// START
bot.onText(/\/start/, (msg) => {
  const user = getUser(msg.from.id, msg.from.first_name);
  save();
  bot.sendMessage(msg.chat.id, `Welcome to ZONO 🎮🔥\n\nHi ${msg.from.first_name}!\n\nYour Zono account is ready.\n\n🎮 /play - Play on website\n👤 /profile - Your stats\n🏆 /leaderboard - Top players\n🎁 /daily - Claim daily bonus\n🐍 /snake - Play Snake\n❌ /tictactoe - Play TicTacToe\n⚔️ /warmode - War Mode stats\n🕵️ /imposter - Imposter lobby`);
});

// PLAY
bot.onText(/\/play/, (msg) => {
  bot.sendMessage(msg.chat.id, `Play Zono now 👇\n${SITE}`, {
    reply_markup: { inline_keyboard: [[{ text: '🎮 Play Zono', url: SITE }]] }
  });
});

// PROFILE
bot.onText(/\/profile/, (msg) => {
  const u = getUser(msg.from.id, msg.from.first_name);
  bot.sendMessage(msg.chat.id, `👤 ${u.name}\n\nPoints: ${u.points}\nWins: ${u.wins}\nWar Kills: ${u.kills}`);
});

// LEADERBOARD
bot.onText(/\/leaderboard/, (msg) => {
  let top = Object.values(db).sort((a,b) => b.points - a.points).slice(0,10);
  let text = '🏆 ZONO LEADERBOARD\n\n';
  top.forEach((u, i) => { text += `${i+1}. ${u.name} - ${u.points} pts\n`; });
  if (!top.length) text += 'No players yet. Be the first!';
  bot.sendMessage(msg.chat.id, text);
});

// DAILY
bot.onText(/\/daily/, (msg) => {
  const u = getUser(msg.from.id, msg.from.first_name);
  u.points += 50;
  save();
  bot.sendMessage(msg.chat.id, `🎁 +50 points! You now have ${u.points} points. Come back tomorrow!`);
});

// WARMODE + IMPOSTER INFO
bot.onText(/\/warmode/, (msg) => {
  bot.sendMessage(msg.chat.id, `⚔️ WAR MODE\nKill enemies, capture places, rescue civilians.\n\nPlay it here: ${SITE}\nYour kills will show in /profile soon.`);
});
bot.onText(/\/imposter/, (msg) => {
  bot.sendMessage(msg.chat.id, `🕵️ IMPOSTER MODE\nCreate a lobby on the website and share the code with friends.\n\nPlay: ${SITE}`);
});

console.log('Zono Bot is running...');