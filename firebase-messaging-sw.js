/* firebase-messaging-sw.js — runs in the background */
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyCCbplkXSNKD624BIfE5jzVyiSXXKuNhh8",
  authDomain: "zonoco.firebaseapp.com",
  projectId: "zonoco",
  storageBucket: "zonoco.firebasestorage.app",
  messagingSenderId: "157338128433",
  appId: "1:157338128433:web:52e35cf7483d5d65cec510"
});

const messaging = firebase.messaging();

/* Background messages — when the tab is hidden or closed */
messaging.onBackgroundMessage((payload) => {
  console.log('[SW] Background message:', payload);

  const title = payload.notification?.title || payload.data?.title || 'Zono';
  const body  = payload.notification?.body  || payload.data?.body  || 'You have a new notification';
  const icon  = payload.notification?.icon  || '/icon-192.png';
  const url   = payload.data?.url || 'https://zono.onrender.com';

  self.registration.showNotification(title, {
    body,
    icon,
    badge: '/icon-192.png',
    data: { url },
    vibrate: [100, 50, 100],
  });
});

/* Click handler — opens the site when notification is tapped */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || 'https://zono.onrender.com';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes('zono.onrender.com') && 'focus' in client) {
          client.focus();
          client.navigate(url);
          return;
        }
      }
      return clients.openWindow(url);
    })
  );
});