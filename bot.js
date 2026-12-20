/* ============================================================================
 *  ZONO GAMES BOT — v2.5
 *  Telegram + Firestore + FCM + chat + duel + daily reminders + promos + QR
 * ============================================================================ */

const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');
const QRCode = require('qrcode');

process.on('unhandledRejection', (err) => console.error('[UNHANDLED]', err));
process.on('uncaughtException',  (err) => console.error('[UNCAUGHT]',  err));

const REQUIRED = ['BOT_TOKEN', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_CLIENT_EMAIL'];
for (const k of REQUIRED) if (!process.env[k]) { console.error(`❌ Missing env: ${k}`); process.exit(1); }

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
const BOT_SELF_URL  = process.env.BOT_SELF_URL || `https://${process.env.RENDER_EXTERNAL_HOSTNAME || 'zono-bot.onrender.com'}`;
const STICKER_DAILY = process.env.STICKER_DAILY || ''; // optional Telegram sticker file_id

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
  if (b.count > 20) return res.status(429).json({ error: 'rate_limited' });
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
  await db.collection('users').doc(tgKey(telegramId)).set({ ...data, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}
async function isRegistered(telegramId) {
  const u = await findUser(telegramId);
  return !!(u && u.registered);
}
function needRegister(chatId) {
  bot.sendMessage(chatId, '👋 You are not signed in yet.\n\nSend /start first.',
    { reply_markup: { inline_keyboard: [[{ text: '✅ Create account', callback_data: 'do_start' }]] } });
}

/* ---------- Ranks ---------- */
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

/* ---------- FCM + Telegram send ---------- */
async function sendPushToUser(uid, title, body, url = SITE) {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) return false;
    const u = snap.data();
    if (!u.fcmToken || u.notifications === false) return false;
    await fcm.send({
      token: u.fcmToken,
      notification: { title, body, icon: '/icon-192.png' },
      data: { url, click_action: url },
      webpush: { fcmOptions: { link: url }, notification: { icon: '/icon-192.png', badge: '/icon-192.png', vibrate: [100, 50, 100] } },
    });
    return true;
  } catch (e) {
    if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token') {
      await db.collection('users').doc(uid).update({ fcmToken: FieldValue.delete() }).catch(() => {});
    }
    return false;
  }
}
async function sendTelegramToUser(u, text, opts = {}) {
  if (!u || !u.telegramId || u.notifications === false) return false;
  try { await bot.sendMessage(u.telegramId, text, opts); return true; } catch (e) { return false; }
}

/* ---------- Chat helpers ---------- */
const roomId = (a, b) => [a, b].sort().join('_');
async function postChatMessage(fromUid, fromName, toUid, text) {
  const rid = roomId(fromUid, toUid);
  const chatRef = db.collection('chats').doc(rid);
  await chatRef.collection('messages').add({
    senderId: fromUid, text, createdAt: FieldValue.serverTimestamp(), viaTelegram: true,
  });
  await chatRef.set({ participants: [fromUid, toUid], lastMessage: text, lastAt: FieldValue.serverTimestamp() }, { merge: true });
}

/* ============================================================================
 *  HTTP API
 * ============================================================================ */
app.get('/healthz', async (req, res) => {
  try {
    const c = await db.collection('users').count().get();
    res.json({ ok: true, version: '2.5', uptime: Math.floor(process.uptime()), users: c.data().count, mode: WEBHOOK_URL ? 'webhook' : 'polling', push: 'fcm', chat: true, duel: true, promos: true, ts: Date.now() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ---------- Link flow ---------- */
const linkTokens = new Map();
const makeToken = () => crypto.randomBytes(24).toString('hex');

app.post('/api/start-link', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid } = req.body || {};
  if (!uid) return res.status(400).json({ error: 'uid required' });
  try {
    const u = await findUser(uid);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const token = makeToken();
    linkTokens.set(token, { uid: u.id, expiresAt: Date.now() + 10 * 60 * 1000 });
    setTimeout(() => linkTokens.delete(token), 10 * 60 * 1000).unref?.();
    res.json({ success: true, url: `${BOT_SELF_URL}/link/${token}` });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/verify-link', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { token, uid } = req.body || {};
  if (!token || !uid) return res.status(400).json({ error: 'token + uid required' });
  const entry = linkTokens.get(token);
  if (!entry || entry.expiresAt < Date.now()) return res.status(400).json({ error: 'invalid_or_expired' });
  if (entry.uid !== uid) return res.status(400).json({ error: 'mismatch' });
  try {
    const u = await findUser(uid);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    await db.collection('users').doc(u.id).set({ pendingTgLink: true, pendingTgLinkAt: FieldValue.serverTimestamp() }, { merge: true });
    linkTokens.delete(token);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/link/:token', (req, res) => {
  const token = req.params.token;
  const entry = linkTokens.get(token);
  if (!entry || entry.expiresAt < Date.now()) {
    return res.status(400).send(`<!DOCTYPE html><html><body style="background:#050507;color:#fff;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0;text-align:center">
      <div><h1 style="color:#ff3366">Link expired</h1><p>This link is no longer valid.</p>
      <a href="${SITE}" style="display:inline-block;margin-top:20px;padding:12px 24px;background:#ccff00;color:#050507;border-radius:12px;font-weight:800;text-decoration:none">Back to Zono</a></div>
    </body></html>`);
  }
  res.send(`<!DOCTYPE html><html><head>
<meta charset="UTF-8"><title>Zono — Linking</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Unbounded:wght@600;800&family=Outfit:wght@400;600;700&display=swap">
<style>
  body{background:#050507;color:#fff;font-family:'Outfit',sans-serif;display:grid;place-items:center;height:100vh;margin:0;text-align:center;padding:20px}
  h1{font-family:'Unbounded',sans-serif;color:#ccff00;font-size:1.8rem;margin-bottom:10px}
  p{color:#8b8b93;max-width:400px;line-height:1.5}
  .btn{display:inline-block;margin-top:24px;padding:14px 28px;background:#ccff00;color:#050507;border-radius:14px;font-weight:800;text-decoration:none;font-size:1rem}
  .spinner{width:44px;height:44px;border:4px solid rgba(255,255,255,.1);border-top-color:#ccff00;border-radius:50%;animation:spin 1s linear infinite;margin:20px auto}
  @keyframes spin{to{transform:rotate(360deg)}}
</style></head><body>
<div><h1>🔗 Opening Zono…</h1>
<p>Please press <b>Start</b> in the Telegram bot to complete linking, then you'll be redirected.</p>
<div class="spinner"></div>
<p style="font-size:.8rem;opacity:.6">If nothing happens in 10 seconds, click below.</p>
<a class="btn" href="${SITE}/dashboard.html?tg_link=${encodeURIComponent(token)}">Open Zono</a></div>
<script>setTimeout(() => { location.href = '${SITE}/dashboard.html?tg_link=${encodeURIComponent(token)}'; }, 4000);</script>
</body></html>`);
});

/* ---------- standard APIs ---------- */
app.get('/api/get-user/:id', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  try {
    const u = await findUser(req.params.id);
    if (!u) return res.json({ exists: false });
    res.json({ exists: true, user: { name: u.displayName || u.name || 'Player', xp: u.xp || 0, wins: u.wins || 0, kills: u.kills || 0, gamesPlayed: u.gamesPlayed || 0, rank: rankFor(u.xp).name, registered: !!u.registered, hasFcm: !!u.fcmToken } });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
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
    if (existing && existing.registered) return res.json({ success: true, exists: true });
    await saveTelegramUser(telegramId, {
      telegramId: numeric, uid: tgKey(telegramId), displayName: name || 'Player', name: name || 'Player',
      xp: 0, wins: 0, losses: 0, draws: 0, gamesPlayed: 0, kills: 0, registered: true, online: true, notifications: true,
      lastSeen: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true, exists: false });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/add-points', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, points = 0, kills = 0, wins = 0, game } = req.body || {};
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });
  try {
    const u = await findUser(telegramId);
    if (!u) return res.json({ error: 'not_registered' });
    const oldXp = u.xp || 0, oldRank = rankFor(oldXp);
    const newXp = oldXp + (Number(points) || 0), newRank = rankFor(newXp);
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
      await sendTelegramToUser(u, `🎉 *Rank up!* You reached *${newRank.name}* ${newRank.icon}\nYou now have ${fmt(newXp)} XP.`, { parse_mode: 'Markdown' });
      await sendPushToUser(u.id, `🎉 Rank up: ${newRank.name}`, `You reached ${newRank.name} with ${fmt(newXp)} XP!`);
    }
    res.json({ success: true, totalXp: newXp, rank: newRank.name });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/link', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, uid, displayName } = req.body || {};
  if (!telegramId || !uid) return res.status(400).json({ error: 'telegramId + uid required' });
  try {
    const numeric = Number(telegramId);
    if (!numeric) return res.status(400).json({ error: 'telegramId must be numeric' });
    const byTg = await findUser(telegramId), byUid = await findUser(uid);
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
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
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
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/notify', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { telegramId, uid, title, message, url } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message required' });
  const sent = { telegram: false, push: false };
  try {
    let u = null;
    if (uid) u = await findUser(uid); else if (telegramId) u = await findUser(telegramId);
    if (!u) return res.json({ skipped: true, reason: 'user_not_found' });
    if (u.telegramId && u.notifications !== false) {
      const text = title ? `*${title}*\n${message}` : message;
      sent.telegram = await sendTelegramToUser(u, text, { parse_mode: 'Markdown', reply_markup: url ? { inline_keyboard: [[{ text: 'Open Zono', url }]] } : undefined });
    }
    if (u.fcmToken) sent.push = await sendPushToUser(u.id, title || 'Zono', message, url || SITE);
    res.json({ success: true, sent });
  } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/test-push', rateLimit, async (req, res) => {
  if (!checkSecret(req, res)) return;
  const { uid, title = 'Test', message = 'Push works!' } = req.body || {};
  if (!uid) return res.status(400).json({ error: 'uid required' });
  try { res.json({ success: await sendPushToUser(uid, title, message) }); }
  catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/', (req, res) => res.send('Zono Bot v2.5 · Telegram + Firestore + FCM + chat + duel + promos ✅'));

/* ============================================================================
 *  Presence
 * ============================================================================ */
const onlineState = new Map();
db.collection('users').where('online', '==', true).onSnapshot(snap => {
  snap.docChanges().forEach(change => {
    if (change.type === 'added') {
      const uid = change.doc.id;
      if (onlineState.get(uid) === false) notifyFriendsOnline(uid, change.doc.data()).catch(() => {});
      onlineState.set(uid, true);
    } else if (change.type === 'removed') onlineState.set(change.doc.id, false);
  });
}, err => console.error('presence:', err.message));

async function notifyFriendsOnline(uid, data) {
  if (!data) return;
  const name = data.displayName || data.name || 'A friend';
  const q = await db.collection('friendships').where('participants', 'array-contains', uid).where('status', '==', 'accepted').limit(10).get();
  for (const d of q.docs) {
    const other = (d.data().participants || []).find(x => x !== uid);
    if (!other) continue;
    const s = await db.collection('users').doc(other).get();
    if (!s.exists) continue;
    const o = s.data();
    if (o.telegramId && o.notifications !== false) bot.sendMessage(o.telegramId, `🟢 *${name}* just came online!\n\nTap to play: ${SITE}`, { parse_mode: 'Markdown' }).catch(() => {});
    if (o.fcmToken && o.notifications !== false) sendPushToUser(other, '🟢 Friend online', `${name} is now online on Zono!`).catch(() => {});
  }
}

/* ============================================================================
 *  Friend request listener
 * ============================================================================ */
const pendingFriendNotified = new Set();
db.collection('friendships').where('status', '==', 'pending').onSnapshot(async snap => {
  for (const change of snap.docChanges()) {
    if (change.type !== 'added') continue;
    const data = change.doc.data();
    if (!data || !data.receiver || !data.sender) continue;
    if (pendingFriendNotified.has(change.doc.id)) continue;
    pendingFriendNotified.add(change.doc.id);

    const receiver = await findUser(data.receiver);
    if (!receiver) continue;
    let senderName = 'Someone';
    try { const sSnap = await db.collection('users').doc(data.sender).get(); if (sSnap.exists) senderName = sSnap.data().displayName || sSnap.data().name || 'Someone'; } catch (e) {}

    if (receiver.telegramId) {
      await bot.sendMessage(receiver.telegramId, `👥 *New friend request*\n\n*${senderName}* wants to be your friend.`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[
          { text: '✅ Accept', callback_data: 'friend_accept:' + change.doc.id },
          { text: '❌ Reject', callback_data: 'friend_reject:' + change.doc.id },
        ]] },
      }).catch(() => {});
    }
    await sendPushToUser(receiver.id, '👥 New friend request', `${senderName} wants to be your friend`, `${SITE}?tab=friends`);
  }
}, err => console.error('friendship listener:', err.message));

/* ============================================================================
 *  Website → bot chat mirror
 * ============================================================================ */
const seenMsgIds = new Set();

app.get('/api/chats', async (req, res) => {
  try {
    const chatsSnap = await db.collection('chats').get();
    let allMessages = [];
    for (const chatDoc of chatsSnap.docs) {
      const msgs = await chatDoc.ref.collection('messages')
        .where('viaTelegram', '==', true).get();
      msgs.forEach(m => allMessages.push(m.data()));
    }
    res.json(allMessages);
  } catch (e) {
    console.log('api/chats error', e);
    res.json([]);
  }
});

db.collectionGroup('messages').where('viaTelegram', '==', true).onSnapshot(snap => {
  snap.docChanges().forEach(async change => {
    // ... rest of your code from line 424 onwards stays EXACTLY the same
  snap.docChanges().forEach(async change => {
    if (change.type !== 'added') return;
    const m = change.doc.data();
    if (!m || !m.senderId || m.viaTelegram) return;
    if (seenMsgIds.has(change.doc.id)) return;
    seenMsgIds.add(change.doc.id);
    const roomRef = change.doc.ref.parent.parent;
    if (!roomRef) return;
    const chatDoc = await roomRef.get();
    const chatData = chatDoc.exists ? chatDoc.data() : null;
    if (!chatData || !chatData.participants) return;
    const [a, b] = chatData.participants;
    const recipientId = (m.senderId === a) ? b : a;
    const recipient = await findUser(recipientId);
    if (!recipient || !recipient.telegramId || recipient.notifications === false) return;
    const sender = await findUser(m.senderId);
    const senderName = sender?.displayName || sender?.name || 'Friend';
    const preview = (m.text || '📷 Image').slice(0, 200);
    await bot.sendMessage(recipient.telegramId, `💬 *${senderName}*: ${preview}\n\n_Reply by just typing in this chat_`, { parse_mode: 'Markdown' }).catch(() => {});
    await db.collection('users').doc(recipient.id).set({ activeChatPartner: m.senderId, activeChatName: senderName }, { merge: true });
  });
}, err => console.error('chat mirror:', err.message));

/* ============================================================================
 *  Daily reminder cron (every hour, sends if not claimed and hour is 9 UTC+... )
 * ============================================================================ */
async function dailyReminderTick() {
  const now = new Date();
  const hour = now.getUTCHours();
  // Send around 9:00 UTC (or 8-10 to be safe)
  if (hour !== 9) return;
  const today = now.toISOString().slice(0, 10);
  try {
    const snap = await db.collection('users').where('registered', '==', true).get();
    let sent = 0;
    for (const d of snap.docs) {
      const u = d.data();
      if (u.lastDaily === today) continue;
      if (u.notifications === false) continue;
      if (u.telegramId) {
        bot.sendMessage(u.telegramId,
          `🎁 *Daily bonus is ready!*\n\nTap /daily to claim your streak bonus.`,
          { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🎁 Claim now', callback_data: 'menu_daily' }]] } }
        ).catch(() => {});
        sent++;
      }
      if (u.fcmToken) {
        sendPushToUser(d.id, '🎁 Daily bonus ready', 'Tap to claim your daily XP!', `${SITE}`).catch(() => {});
      }
    }
    console.log(`Daily reminders sent to ${sent} users`);
  } catch (e) { console.error('daily cron:', e); }
}
setInterval(dailyReminderTick, 60 * 60 * 1000); // every hour
// also run once at startup (for immediate testing)
setTimeout(dailyReminderTick, 15 * 1000);

/* ============================================================================
 *  Menus
 * ============================================================================ */
function mainMenu() {
  return { inline_keyboard: [
    [{ text: '🎮 Play on Zono', url: SITE }],
    [{ text: '👤 Profile', callback_data: 'menu_profile' }, { text: '🏆 Leaderboard', callback_data: 'menu_lb' }],
    [{ text: '🎁 Daily bonus', callback_data: 'menu_daily' }, { text: '🕹 Games', callback_data: 'menu_games' }],
    [{ text: '👥 Friends', callback_data: 'menu_friends' }, { text: '💬 Chat', callback_data: 'menu_chat' }],
    [{ text: '⚔️ Duel', callback_data: 'menu_duel' }, { text: '📊 Account', callback_data: 'menu_account' }],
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
  if (isMax) { let best = -Infinity; for (let i = 0; i < 9; i++) if (board[i] === '') { board[i] = 'O'; best = Math.max(best, minimax(board, false, depth+1)); board[i] = ''; } return best; }
  else { let best = Infinity; for (let i = 0; i < 9; i++) if (board[i] === '') { board[i] = 'X'; best = Math.min(best, minimax(board, true, depth+1)); board[i] = ''; } return best; }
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
 *  Duel state
 * ============================================================================ */
const duelInvites = new Map(); // token -> { fromUid, toUid, gameId, createdAt }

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
      bot.sendMessage(msg.chat.id, `🎮 Welcome to *Zono*, ${name}!\n\nYour account is live. Tap below:`, { parse_mode: 'Markdown', reply_markup: mainMenu() });
    } else {
      await saveTelegramUser(id, { registered: true, displayName: name, name, online: true, lastSeen: FieldValue.serverTimestamp() });
      bot.sendMessage(msg.chat.id, `👋 Welcome back, *${name}*!\n\nWhat would you like to do?`, { parse_mode: 'Markdown', reply_markup: mainMenu() });
    }
  } catch (e) { console.error('/start', e); bot.sendMessage(msg.chat.id, '⚠️ Try /start again.'); }
});

bot.onText(/\/linkverify\s+(\S+)/, async (msg, match) => {
  const tgId = msg.from.id;
  const token = match[1].trim();
  const entry = linkTokens.get(token);
  if (!entry || entry.expiresAt < Date.now()) {
    return bot.sendMessage(msg.chat.id, '❌ That link is expired or invalid. Please try linking again from the website.');
  }
  try {
    const targetUser = await findUser(entry.uid);
    if (!targetUser) return bot.sendMessage(msg.chat.id, '❌ Website account not found.');
    const tgUser = await findUser(tgId);
    const merged = {
      telegramId: tgId, registered: true, online: true,
      displayName: targetUser.displayName || targetUser.name || msg.from.first_name || 'Player',
      name: targetUser.name || targetUser.displayName || msg.from.first_name || 'Player',
      updatedAt: FieldValue.serverTimestamp(),
    };
    const xpA = (tgUser && tgUser.xp) || 0, xpB = targetUser.xp || 0;
    if (xpB > xpA) merged.xp = xpB; else if (xpA > 0) merged.xp = xpA;
    const wA = (tgUser && tgUser.wins) || 0, wB = targetUser.wins || 0;
    if (wB > wA) merged.wins = wB; else if (wA > 0) merged.wins = wA;
    await db.collection('users').doc(targetUser.id).set(merged, { merge: true });
    if (tgUser && tgUser.id !== targetUser.id) await db.collection('users').doc(tgUser.id).delete().catch(() => {});
    linkTokens.delete(token);
    bot.sendMessage(msg.chat.id, `✅ *Linked!* Your Telegram is now connected to *${targetUser.displayName || targetUser.name}* on Zono.\n\nGo back to the website — you're done.`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🌐 Open Zono', url: SITE }]] } });
  } catch (e) { console.error('/linkverify', e); bot.sendMessage(msg.chat.id, '⚠️ Could not complete linking. Try again.'); }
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
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '✏️ Open website', url: `${SITE}?tg=${msg.from.id}` }]] } });
  } catch (e) { console.error(e); }
});

bot.onText(/\/account/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const rank = rankFor(u.xp || 0);
    const friendCount = (await db.collection('friendships').where('participants', 'array-contains', u.id).where('status', '==', 'accepted').get()).size;
    const matchCount = (await db.collection('matchHistory').where('uid', '==', u.id).get()).size;
    const c = u.character || {};
    const charText = c.skin ? `Skin ${c.skin.slice(0,7)} · Hair ${c.hair ?? 0} · Shirt ${c.shirt || '?'}` : 'Default';
    let text = `📇 *Your full Zono account*\n\n`;
    text += `*Zono ID:* \`${u.zonoId || 'not set'}\`\n*Email:* ${u.email || '—'}\n*Display name:* ${u.displayName || u.name || '—'}\n*Internal uid:* \`${u.id}\`\n\n`;
    text += `*Rank:* ${rank.name} ${rank.icon}\n*XP:* ${fmt(u.xp)}\n*Wins / Losses / Draws:* ${u.wins || 0} / ${u.losses || 0} / ${u.draws || 0}\n*Matches played:* ${u.gamesPlayed || 0}\n*War kills:* ${u.kills || 0}\n*Daily streak:* ${u.dailyStreak || 0} 🔥\n*Friends:* ${friendCount}\n*Match records:* ${matchCount}\n\n`;
    text += `*Telegram ID:* ${u.telegramId || 'not linked'}\n*Web push:* ${u.fcmToken ? '✅ connected' : '⚪ not set'}\n*Notifications:* ${u.notifications === false ? '🔕 off' : '🔔 on'}\n\n`;
    text += `*Character:* ${charText}\n*Last game:* ${u.lastGame || '—'}\n*Created:* ${u.createdAt?.toDate ? u.createdAt.toDate().toLocaleDateString() : '—'}\n*Last seen:* ${u.lastSeen?.toDate ? u.lastSeen.toDate().toLocaleString() : '—'}\n`;
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🌐 Open on website', url: `${SITE}?tg=${msg.from.id}` }], [{ text: '🔑 Show my Zono ID', callback_data: 'menu_myid' }]] } });
  } catch (e) { console.error('/account', e); }
});

bot.onText(/\/myid/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const u = await findUser(msg.from.id);
  bot.sendMessage(msg.chat.id, `🪪 *Your Zono ID*\n\n\`${u.zonoId || 'not set'}\`\n\n*Email:* ${u.email || '—'}\n*Internal uid:* \`${u.id}\`\n\n_Share the Zono ID with friends so they can add you._\n_To log in on a new device, use your email + password on the website._`, { parse_mode: 'Markdown' });
});

bot.onText(/\/login/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const loginToken = crypto.randomBytes(16).toString('hex');
    await db.collection('users').doc(u.id).set({ loginToken, loginTokenExpires: Date.now() + 5 * 60 * 1000 }, { merge: true });
    const loginUrl = `${SITE}/login.html?tg_email=${encodeURIComponent(u.email || '')}&login_token=${loginToken}`;
    bot.sendMessage(msg.chat.id, `🔐 *One-time login link*\n\nEmail: *${u.email || '—'}*\n\nTap below to open the login page with your email pre-filled. Valid for 5 minutes.`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🔓 Open Zono login', url: loginUrl }]] } });
  } catch (e) { console.error('/login', e); }
});

bot.onText(/\/stats/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const games = u.gamesPlayed || 0, wins = u.wins || 0;
    const winRate = games ? Math.round((wins / games) * 100) : 0;
    const kd = wins ? ((u.kills || 0) / Math.max(games - wins, 1)).toFixed(2) : (u.kills || 0).toFixed(2);
    bot.sendMessage(msg.chat.id, `📊 *Your Stats*\n\n*Win rate:* ${winRate}%\n*W / L / D:* ${wins} / ${u.losses || 0} / ${u.draws || 0}\n*K/D:* ${kd}\n*Total XP:* ${fmt(u.xp)}\n*Daily streak:* ${u.dailyStreak || 0} 🔥`, { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/leaderboard/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const snap = await db.collection('users').orderBy('xp', 'desc').limit(10).get();
    const rows = [];
    snap.forEach(d => { const u = d.data() || {}; if (!u.registered || (u.xp || 0) <= 0) return; rows.push({ name: u.displayName || u.name || 'Player', xp: u.xp || 0, wins: u.wins || 0 }); });
    if (!rows.length) return bot.sendMessage(msg.chat.id, '🏆 Leaderboard is empty.');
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
    if (STICKER_DAILY) bot.sendSticker(msg.chat.id, STICKER_DAILY).catch(() => {});
  } catch (e) { console.error(e); }
});

bot.onText(/\/play/, async (msg) => {
  if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
  const url = `${SITE}?tg=${msg.from.id}`;
  bot.sendMessage(msg.chat.id, `🎮 Open Zono:\n${url}`, { reply_markup: { inline_keyboard: [[{ text: 'Play Zono', url }]] } });
});

bot.onText(/\/link(?:\s+(.+))?/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const arg = (match[1] || '').trim();
    if (arg && arg.length >= 4) {
      const other = await findUser(arg);
      if (!other) return bot.sendMessage(msg.chat.id, `No website user found for \`${arg}\`.`, { parse_mode: 'Markdown' });
      const tgUser = u;
      const merged = { telegramId: msg.from.id, registered: true, online: true, displayName: other.displayName || other.name || msg.from.first_name || 'Player', name: other.name || other.displayName || msg.from.first_name || 'Player', updatedAt: FieldValue.serverTimestamp() };
      const xpA = (tgUser && tgUser.xp) || 0, xpB = other.xp || 0;
      if (xpB > xpA) merged.xp = xpB; else if (xpA > 0) merged.xp = xpA;
      await db.collection('users').doc(other.id).set(merged, { merge: true });
      if (tgUser && tgUser.id !== other.id) await db.collection('users').doc(tgUser.id).delete().catch(() => {});
      return bot.sendMessage(msg.chat.id, `✅ *Linked!* Your Telegram is now connected to *${other.displayName || other.name}*.`, { parse_mode: 'Markdown' });
    }
    bot.sendMessage(msg.chat.id, `🔗 *Link your Telegram to a Zono account*\n\n*Option 1:* Log in on the website → tap *Link Telegram* in the sidebar. No app needed.\n\n*Option 2:* Send \`/link <zono-id-or-uid>\` here.\n\nExample: \`/link ZONO-A7X9K2\``, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🌐 Open Zono', url: SITE }]] } });
  } catch (e) { console.error('/link', e); }
});

bot.onText(/\/notify\s*(.*)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const arg = (match[1] || '').trim().toLowerCase();
    const u = await findUser(msg.from.id);
    if (arg === 'off') { await db.collection('users').doc(u.id).set({ notifications: false }, { merge: true }); return bot.sendMessage(msg.chat.id, '🔕 Notifications off.'); }
    if (arg === 'on')  { await db.collection('users').doc(u.id).set({ notifications: true },  { merge: true }); return bot.sendMessage(msg.chat.id, '🔔 Notifications on.'); }
    const status = u.notifications === false ? '🔕 Off' : '🔔 On';
    const fcmStatus = u.fcmToken ? '✅ connected' : '⚪ not set';
    bot.sendMessage(msg.chat.id, `Notifications: *${status}*\nWeb push: ${fcmStatus}\n\nUse: /notify on | /notify off`, { parse_mode: 'Markdown' });
  } catch (e) { console.error(e); }
});

bot.onText(/\/friends/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const pendingQ = await db.collection('friendships').where('receiver', '==', u.id).where('status', '==', 'pending').limit(10).get();
    const acceptedQ = await db.collection('friendships').where('participants', 'array-contains', u.id).where('status', '==', 'accepted').limit(20).get();
    let text = ''; const buttons = [];
    if (!pendingQ.empty) {
      text += '📥 *Pending requests*\n';
      for (const d of pendingQ.docs) {
        const fData = d.data(); let senderName = 'Player';
        try { const s = await db.collection('users').doc(fData.sender).get(); if (s.exists) senderName = s.data().displayName || s.data().name || 'Player'; } catch (e) {}
        text += `• ${senderName}\n`;
        buttons.push([{ text: `✅ Accept ${senderName}`, callback_data: 'friend_accept:' + d.id }, { text: '❌ Reject', callback_data: 'friend_reject:' + d.id }]);
      }
      text += '\n';
    }
    if (!acceptedQ.empty) {
      text += '👥 *Friends*\n';
      const friends = [];
      await Promise.all(acceptedQ.docs.map(async d => { const uid = (d.data().participants || []).find(x => x !== u.id); if (!uid) return; const s = await db.collection('users').doc(uid).get(); if (s.exists) friends.push({ uid, ...s.data() }); }));
      friends.forEach(f => { const online = f.online ? '🟢' : '⚫'; text += `${online} ${f.displayName || f.name || 'Player'} — ${rankFor(f.xp).name}\n`; });
      text += '\n_Tap 💬 Chat to start talking_\n';
      buttons.push([{ text: '💬 Chat with a friend', callback_data: 'menu_chat' }]);
    }
    if (!text) text = '👥 No friends or requests yet.';
    const opts = { parse_mode: 'Markdown' }; if (buttons.length) opts.reply_markup = { inline_keyboard: buttons };
    bot.sendMessage(msg.chat.id, text, opts);
  } catch (e) { console.error('/friends', e); }
});

bot.onText(/\/chat(?:\s+(.+))?/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const arg = (match[1] || '').trim();
    const q = await db.collection('friendships').where('participants', 'array-contains', u.id).where('status', '==', 'accepted').limit(20).get();
    if (q.empty) return bot.sendMessage(msg.chat.id, '👥 Add some friends first. Use /friends to see pending requests.');
    const friends = [];
    await Promise.all(q.docs.map(async d => { const uid = (d.data().participants || []).find(x => x !== u.id); if (!uid) return; const s = await db.collection('users').doc(uid).get(); if (s.exists) friends.push({ uid, ...s.data() }); }));
    if (arg) {
      const found = friends.find(f => (f.displayName || f.name || '').toLowerCase().includes(arg.toLowerCase()));
      if (!found) return bot.sendMessage(msg.chat.id, `No friend named "${arg}". Use /chat to see the list.`);
      await setActiveChatPartner(u.id, found.uid, found.displayName || found.name || 'Friend');
      return bot.sendMessage(msg.chat.id, `💬 Chat partner set: *${found.displayName || found.name}*\n\nJust type a message to send it.`, { parse_mode: 'Markdown' });
    }
    const buttons = friends.map(f => [{ text: `💬 ${f.displayName || f.name || 'Friend'}${f.online ? ' 🟢' : ' ⚫'}`, callback_data: 'chat_pick:' + f.uid + ':' + (f.displayName || f.name || 'Friend') }]);
    buttons.push([{ text: '❌ Cancel active chat', callback_data: 'chat_clear' }]);
    bot.sendMessage(msg.chat.id, '💬 *Pick a friend to chat with*\n\nAfter choosing, just type any message.', { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } });
  } catch (e) { console.error('/chat', e); }
});

/* ---------- /duel <friend name> ---------- */
bot.onText(/\/duel(?:\s+(.+))?/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const arg = (match[1] || '').trim();

    const q = await db.collection('friendships').where('participants', 'array-contains', u.id).where('status', '==', 'accepted').limit(20).get();
    if (q.empty) return bot.sendMessage(msg.chat.id, '👥 Add friends first with /friends.');

    const friends = [];
    await Promise.all(q.docs.map(async d => { const uid = (d.data().participants || []).find(x => x !== u.id); if (!uid) return; const s = await db.collection('users').doc(uid).get(); if (s.exists) friends.push({ uid, ...s.data() }); }));

    if (!arg) {
      const buttons = friends.map(f => [{ text: `⚔️ ${f.displayName || f.name || 'Friend'}${f.online ? ' 🟢' : ' ⚫'}`, callback_data: 'duel_pick:' + f.uid }]);
      buttons.push([{ text: '⬅ Back', callback_data: 'menu_main' }]);
      return bot.sendMessage(msg.chat.id, '⚔️ *Pick a friend to duel*', { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } });
    }

    const found = friends.find(f => (f.displayName || f.name || '').toLowerCase().includes(arg.toLowerCase()));
    if (!found) return bot.sendMessage(msg.chat.id, `No friend named "${arg}".`);
    if (!found.telegramId) return bot.sendMessage(msg.chat.id, `😕 *${found.displayName || found.name}* is not linked to Telegram yet. Ask them to /start the bot.`, { parse_mode: 'Markdown' });

    const token = makeToken();
    duelInvites.set(token, { fromUid: u.id, toUid: found.uid, createdAt: Date.now() });
    setTimeout(() => duelInvites.delete(token), 15 * 60 * 1000).unref?.();

    await bot.sendMessage(found.telegramId,
      `⚔️ *Challenge!*\n\n*${u.displayName || u.name}* wants to duel you in *War Mode*.`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[
          { text: '⚔️ Accept', callback_data: 'duel_accept:' + token },
          { text: '❌ Decline', callback_data: 'duel_decline:' + token },
        ]] },
      }).catch(() => {});

    bot.sendMessage(msg.chat.id, `⚔️ Challenge sent to *${found.displayName || found.name}*!`, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/duel', e); }
});

/* ---------- /submit <game> <score> ---------- */
bot.onText(/\/submit\s+(\S+)\s+(\d+)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const game = match[1].toLowerCase();
    const score = parseInt(match[2], 10);
    if (score <= 0 || score > 99999) return bot.sendMessage(msg.chat.id, 'Score must be between 1 and 99999.');
    const xp = Math.min(Math.max(Math.floor(score / 10), 1), 50);
    await db.collection('users').doc(u.id).set({
      xp: FieldValue.increment(xp), gamesPlayed: FieldValue.increment(1), lastGame: game, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await db.collection('matchHistory').add({
      uid: u.id, telegramId: msg.from.id, game, score, xp, won: false, at: FieldValue.serverTimestamp(),
    });
    const fresh = await findUser(msg.from.id);
    bot.sendMessage(msg.chat.id, `✅ Submitted *${game}* score: *${score}*\n+${xp} XP\nTotal: ${fmt(fresh.xp)} XP`, { parse_mode: 'Markdown' });
  } catch (e) { console.error('/submit', e); }
});

/* ---------- /qr ---------- */
bot.onText(/\/qr/, async (msg) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const u = await findUser(msg.from.id);
    const id = u.zonoId || ('ZONO-' + msg.from.id);
    const buf = await QRCode.toBuffer(id, { width: 480, margin: 2, color: { dark: '#050507', light: '#ccff00' } });
    await bot.sendPhoto(msg.chat.id, buf, { caption: `🪪 Your Zono ID QR\n\`${id}\``, parse_mode: 'Markdown' });
  } catch (e) { console.error('/qr', e); bot.sendMessage(msg.chat.id, '⚠️ Could not generate QR.'); }
});

/* ---------- /redeem CODE ---------- */
bot.onText(/\/redeem\s+(\S+)/, async (msg, match) => {
  try {
    if (!await isRegistered(msg.from.id)) return needRegister(msg.chat.id);
    const code = match[1].trim().toUpperCase();
    const u = await findUser(msg.from.id);
    const ref = db.collection('promoCodes').doc(code);
    const snap = await ref.get();
    if (!snap.exists) return bot.sendMessage(msg.chat.id, '❌ Invalid code.');
    const data = snap.data() || {};
    if (data.expiresAt && Date.now() > data.expiresAt) return bot.sendMessage(msg.chat.id, '❌ This code has expired.');
    if ((data.maxUses || 100) <= (data.usedBy || []).length) return bot.sendMessage(msg.chat.id, '❌ This code has been fully redeemed.');
    if ((data.usedBy || []).includes(u.id)) return bot.sendMessage(msg.chat.id, '❌ You already redeemed this code.');
    const xp = Number(data.xp || 50);
    await ref.update({ usedBy: FieldValue.arrayUnion(u.id) });
    await db.collection('users').doc(u.id).set({ xp: FieldValue.increment(xp), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    const fresh = await findUser(msg.from.id);
    bot.sendMessage(msg.chat.id, `🎉 Code redeemed!\n+${xp} XP\nTotal: ${fmt(fresh.xp)} XP`);
  } catch (e) { console.error('/redeem', e); }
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
    bot.sendMessage(msg.chat.id, `🎯 *Lobby found*\nGame: ${found.data.gameId}\nPlayers: ${(found.data.players || []).length}/${found.data.maxPlayers || 8}`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🚪 Join lobby', url: `${SITE}/games/lobby.html?match=${found.id}` }]] } });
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
  if (mode === 'tg' || mode === 'both') await sendTelegramToUser(u, `✅ Telegram test for *${u.displayName || u.name}*`, { parse_mode: 'Markdown' });
  if (mode === 'push' || mode === 'both') {
    if (!u.fcmToken) bot.sendMessage(msg.chat.id, '⚠️ No FCM token. Open site → click Enable notifications.');
    else {
      const ok = await sendPushToUser(u.id, '🔔 Push test', 'If you see this, web push works!');
      bot.sendMessage(msg.chat.id, ok ? '✅ Push sent. Check your browser.' : '❌ Push failed.');
    }
  }
});

bot.onText(/\/help/, async (msg) => {
  bot.sendMessage(msg.chat.id,
    `🆘 *Zono Bot Help*\n\n` +
    `*Account*\n/start — create account\n/account — full account dump\n/profile — stats\n/myid — your Zono ID\n/qr — QR code of your ID\n/login — one-time login link\n/stats — detailed stats\n/link — link website account\n/notify on|off\n\n` +
    `*Play*\n/play — open website\n/games — game menu\n/tictactoe — play in chat\n/submit game score — submit solo score\n/invite CODE — join lobby\n/duel @friend — challenge a friend\n\n` +
    `*Social*\n/friends — friends & requests\n/chat — pick a friend to chat with\n/leaderboard — top 10\n/daily — daily bonus\n\n` +
    `*Rewards*\n/redeem CODE — redeem promo code\n\n` +
    `*Testing*\n/test — test Telegram + push\n/test tg — Telegram only\n/test push — push only\n\n` +
    `*Other*\n/report text\n/help`,
    { parse_mode: 'Markdown' });
});

async function setActiveChatPartner(uid, partnerUid, partnerName) {
  await db.collection('users').doc(uid).set({ activeChatPartner: partnerUid, activeChatName: partnerName }, { merge: true });
}
async function clearActiveChatPartner(uid) {
  await db.collection('users').doc(uid).set({ activeChatPartner: FieldValue.delete(), activeChatName: FieldValue.delete() }, { merge: true });
}

/* ---------- Non-command text: chat relay ---------- */
bot.on('message', async (msg) => {
  const text = msg.text;
  if (!text || text.startsWith('/')) return;
  const id = msg.from.id;
  if (!await isRegistered(id)) return needRegister(msg.chat.id);
  const u = await findUser(id);
  if (!u) return;
  if (u.activeChatPartner) {
    const partnerUid = u.activeChatPartner;
    const partner = await findUser(partnerUid);
    if (!partner) { await clearActiveChatPartner(id); return bot.sendMessage(msg.chat.id, '⚠️ Your chat partner no longer exists. Pick another with /chat.'); }
    await postChatMessage(u.id, u.displayName || u.name, partnerUid, text);
    if (partner.telegramId) {
      await bot.sendMessage(partner.telegramId, `💬 *${u.displayName || u.name}*: ${text}`, { parse_mode: 'Markdown' }).catch(() => {});
      await setActiveChatPartner(partner.id, u.id, u.displayName || u.name);
    }
    bot.sendMessage(msg.chat.id, `✅ Sent to *${partner.displayName || partner.name}*`, { parse_mode: 'Markdown' });
    return;
  }
  bot.sendMessage(msg.chat.id, `💬 You don't have an active chat partner.\n\nUse /chat to pick a friend, then just type a message.`, { reply_markup: { inline_keyboard: [[{ text: '💬 Pick a friend', callback_data: 'menu_chat' }]] } });
});

/* ============================================================================
 *  Callback query
 * ============================================================================ */
bot.on('callback_query', async (q) => {
  try {
    const data = q.data || '';
    const userId = q.from.id;
    const chatId = q.message.chat.id;

    if (data.startsWith('friend_accept:') || data.startsWith('friend_reject:')) {
      const [action, fid] = data.split(':');
      const fRef = db.collection('friendships').doc(fid);
      const fSnap = await fRef.get();
      if (!fSnap.exists) return bot.answerCallbackQuery(q.id, { text: 'Request no longer exists' });
      const fData = fSnap.data();
      const u = await findUser(userId);
      if (!u) return bot.answerCallbackQuery(q.id, { text: 'Account not linked' });
      if (action === 'friend_accept') {
        await fRef.update({ status: 'accepted' });
        bot.answerCallbackQuery(q.id, { text: '✅ Friend accepted' });
        const sender = await findUser(fData.sender);
        if (sender && sender.telegramId) await sendTelegramToUser(sender, `✅ *${u.displayName || u.name}* accepted your friend request!`, { parse_mode: 'Markdown' });
        if (sender) await sendPushToUser(sender.id, '✅ Friend accepted', `${u.displayName || u.name} accepted your friend request`);
        await bot.editMessageText(`✅ You and *${sender?.displayName || 'them'}* are now friends!`, { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown' });
      } else {
        await fRef.update({ status: 'rejected' });
        bot.answerCallbackQuery(q.id, { text: '❌ Rejected' });
        await bot.editMessageText('❌ Friend request rejected.', { chat_id: chatId, message_id: q.message.message_id });
      }
      return;
    }

    if (data.startsWith('chat_pick:')) {
      const parts = data.split(':');
      const partnerUid = parts[1];
      const partnerName = parts.slice(2).join(':') || 'Friend';
      const u = await findUser(userId);
      if (!u) return bot.answerCallbackQuery(q.id, { text: 'Account not linked' });
      await setActiveChatPartner(u.id, partnerUid, partnerName);
      bot.answerCallbackQuery(q.id, { text: 'Chat started' });
      await bot.editMessageText(`💬 *Now chatting with ${partnerName}*\n\nJust type a message to send it.`, { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown' });
      return;
    }
    if (data === 'chat_clear') {
      const u = await findUser(userId);
      if (u) await clearActiveChatPartner(u.id);
      bot.answerCallbackQuery(q.id, { text: 'Chat cleared' });
      await bot.editMessageText('💬 Active chat cleared.', { chat_id: chatId, message_id: q.message.message_id });
      return;
    }

    /* Duel flow */
    if (data.startsWith('duel_pick:')) {
      const partnerUid = data.split(':')[1];
      const u = await findUser(userId);
      if (!u) return bot.answerCallbackQuery(q.id, { text: 'Account not linked' });
      const partner = await findUser(partnerUid);
      if (!partner || !partner.telegramId) return bot.answerCallbackQuery(q.id, { text: 'Friend not on Telegram' });

      const token = makeToken();
      duelInvites.set(token, { fromUid: u.id, toUid: partner.id, createdAt: Date.now() });
      setTimeout(() => duelInvites.delete(token), 15 * 60 * 1000).unref?.();

      await bot.sendMessage(partner.telegramId,
        `⚔️ *Challenge!*\n\n*${u.displayName || u.name}* wants to duel you in *War Mode*.`,
        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[
          { text: '⚔️ Accept', callback_data: 'duel_accept:' + token },
          { text: '❌ Decline', callback_data: 'duel_decline:' + token },
        ]] } }).catch(() => {});
      bot.answerCallbackQuery(q.id, { text: 'Challenge sent!' });
      await bot.editMessageText(`⚔️ Challenge sent to *${partner.displayName || partner.name}*!`, { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown' });
      return;
    }

    if (data.startsWith('duel_accept:')) {
      const token = data.split(':')[1];
      const duel = duelInvites.get(token);
      if (!duel) return bot.answerCallbackQuery(q.id, { text: 'Challenge expired' });

      const from = await findUser(duel.fromUid);
      const to = await findUser(duel.toUid);
      if (!from || !to) return bot.answerCallbackQuery(q.id, { text: 'User not found' });

      // Create a War Mode lobby with both players
      const m = await db.collection('warMatches').add({
        gameId: 'war', players: [from.id, to.id], host: from.id,
        maxPlayers: 8, status: 'active', phase: 'lobby',
        teams: { red: [from.id], blue: [to.id] }, ready: [],
        createdAt: FieldValue.serverTimestamp(),
      });
      const url = `${SITE}/games/lobby.html?match=${m.id}`;
      duelInvites.delete(token);

      await bot.answerCallbackQuery(q.id, { text: '⚔️ Duel accepted!' });
      await bot.editMessageText(`⚔️ *Duel accepted!*\n\nLobby created — tap to join:`, { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🚪 Join lobby', url }]] } });

      await bot.sendMessage(from.telegramId, `⚔️ *${to.displayName || to.name}* accepted your duel!\n\nJoin the lobby:`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '🚪 Join lobby', url }]] } }).catch(() => {});
      return;
    }

    if (data.startsWith('duel_decline:')) {
      const token = data.split(':')[1];
      const duel = duelInvites.get(token);
      if (duel) {
        const from = await findUser(duel.fromUid);
        if (from && from.telegramId) bot.sendMessage(from.telegramId, `❌ *${q.from.first_name || 'Friend'}* declined your duel.`, { parse_mode: 'Markdown' }).catch(() => {});
        duelInvites.delete(token);
      }
      bot.answerCallbackQuery(q.id, { text: 'Duel declined' });
      await bot.editMessageText('❌ Duel declined.', { chat_id: chatId, message_id: q.message.message_id });
      return;
    }

    if (data === 'do_start') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/start' }); }
    if (data === 'menu_main') { bot.answerCallbackQuery(q.id); return bot.editMessageText('📋 *Main Menu*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: mainMenu() }); }
    if (data === 'menu_profile') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/profile' }); }
    if (data === 'menu_lb') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/leaderboard' }); }
    if (data === 'menu_daily') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/daily' }); }
    if (data === 'menu_games') { bot.answerCallbackQuery(q.id); return bot.editMessageText('🕹 *Choose a game*', { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown', reply_markup: gamesMenu() }); }
    if (data === 'menu_stats') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/stats' }); }
    if (data === 'menu_friends') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/friends' }); }
    if (data === 'menu_chat') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/chat' }); }
    if (data === 'menu_account') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/account' }); }
    if (data === 'menu_myid') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/myid' }); }
    if (data === 'menu_help') { bot.answerCallbackQuery(q.id); return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/help' }); }
    if (data === 'menu_duel') {
      bot.answerCallbackQuery(q.id);
      // delegate to duel flow
      return bot.emit('text', { from: q.from, chat: { id: chatId }, text: '/duel' });
    }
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
          [{ text: '🔗 Link account', callback_data: 'menu_linkhelp' }],
          [{ text: '⬅ Back', callback_data: 'menu_main' }],
        ]},
      });
    }
    if (data === 'menu_linkhelp') {
      bot.answerCallbackQuery(q.id);
      return bot.editMessageText(
        `🔗 *Link your Telegram to a Zono account*\n\n*Step 1:* Log in on the website.\n*Step 2:* Tap *Link Telegram* in the sidebar.\n*Step 3:* Come back to this chat and press Start.\n\nOr send: \`/link <Zono ID or uid>\``,
        { chat_id: chatId, message_id: q.message.message_id, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🌐 Open Zono', url: SITE }], [{ text: '⬅ Back', callback_data: 'menu_settings' }]] } });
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
    if (u.telegramId && u.notifications !== false) { try { await bot.sendMessage(u.telegramId, `📢 *Announcement*\n\n${text}`, { parse_mode: 'Markdown' }); tgSent++; } catch {} }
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

/* ---------- Admin: create promo code ---------- */
bot.onText(/\/promo\s+(\S+)\s+(\d+)(?:\s+(\d+))?/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Admin only');
  const code = match[1].trim().toUpperCase();
  const xp = parseInt(match[2], 10);
  const maxUses = parseInt(match[3] || '100', 10);
  await db.collection('promoCodes').doc(code).set({
    xp, maxUses, usedBy: [],
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    createdAt: FieldValue.serverTimestamp(),
  });
  bot.sendMessage(msg.chat.id, `✅ Promo code created: *${code}* → +${xp} XP, max ${maxUses} uses`, { parse_mode: 'Markdown' });
});

/* ============================================================================
 *  Startup
 * ============================================================================ */
if (!WEBHOOK_URL) {
  const server = app.listen(PORT, () => console.log(`✅ Zono Bot v2.5 running on port ${PORT}`));
  function shutdown(sig) {
    console.log(`\n${sig} received, shutting down…`);
    try { bot.stopPolling(); } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
} else {
  console.log(`✅ Zono Bot v2.5 running (webhook) on ${WEBHOOK_URL}`);
}
