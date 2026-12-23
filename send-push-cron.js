const admin = require('firebase-admin');
admin.initializeApp({
  credential: admin.credential.cert({
    project_id: "zonoco",
    private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    client_email: process.env.FIREBASE_CLIENT_EMAIL,
  })
});

async function run() {
  const db = admin.firestore();
  const chats = await db.collection('chats').get();
  let sent = 0, skipped = 0;

  for (const chat of chats.docs) {
    const chatData = chat.data();
    const participants = chatData.participants || [];
    if (participants.length < 2) continue;

    const msgs = await chat.ref.collection('messages')
      .where('isPushSent', '==', false).get();

    for (const m of msgs.docs) {
      const data = m.data();
      const receiverId = participants.find(uid => uid !== data.senderId);
      if (!receiverId) { await m.ref.update({ isPushSent: true }); skipped++; continue; }

      const userDoc = await db.doc(`users/${receiverId}`).get();
      const token = userDoc.data()?.fcmToken;

      if (token) {
        try {
          await admin.messaging().send({
            token,
            notification: {
              title: 'Zono — New message',
              body: data.text || '📷 Image',
            },
            data: { url: 'https://zono.onrender.com/dashboard.html' },
            webpush: { fcmOptions: { link: 'https://zono.onrender.com/dashboard.html' } }
          });
          sent++;
          console.log('Sent to', receiverId);
        } catch (e) {
          console.log('Failed', receiverId, e.message);
          // If token is dead, clear it so we don't retry forever
          if (e.code === 'messaging/registration-token-not-registered' ||
              e.code === 'messaging/invalid-registration-token') {
            await db.doc(`users/${receiverId}`).update({ fcmToken: admin.firestore.FieldValue.delete() }).catch(() => {});
          }
        }
      } else {
        skipped++;
      }
      await m.ref.update({ isPushSent: true });
    }
  }
  console.log(`Done. sent=${sent} skipped=${skipped}`);
}
run().catch(e => { console.error(e); process.exit(1); });