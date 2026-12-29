// Firebase Messaging (Push-Benachrichtigungen) bewusst HIER direkt mit rein,
// nicht als eigene firebase-messaging-sw.js mit eigener Registrierung
// (Auftrag t.duong 29.12.2026, Fehlersuche "Push kam gestern an, heute
// nicht mehr"): ein Scope ('/') kann nur EINEN aktiven Service Worker haben.
// ixPushRegister()/maPushRegister() registrierten bisher zusätzlich
// firebase-messaging-sw.js auf demselben Scope wie dieser hier - jedes Mal,
// wenn sich DIESER Service Worker danach selbst aktualisiert (automatischer
// 5-Minuten-Check unten im Hauptskript, self.skipWaiting()+clients.claim()
// bei jeder neuen Version), übernahm er den Scope zurück und verdrängte
// firebase-messaging-sw.js wieder - Push-Events landeten dann hier, wo es
// bis jetzt keinen 'push'-Handler gab, und verschwanden spurlos. FCM meldet
// in diesem Fall trotzdem "erfolgreich zugestellt", weil aus Sicht von
// Firebase die Zustellung an den Browser geklappt hat - nur die Anzeige im
// Browser blieb aus. Fix: EIN Service Worker für beides, siehe
// onBackgroundMessage unten.
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: "AIzaSyBzuk8yEBbBf6Thp0Lu76pXarw2IkHJXNw",
  authDomain: "glsc-eabb6.firebaseapp.com",
  projectId: "glsc-eabb6",
  storageBucket: "glsc-eabb6.firebasestorage.app",
  messagingSenderId: "565990660261",
  appId: "1:565990660261:web:5607161b999f1c88a9954c",
});
firebase.messaging().onBackgroundMessage(function(payload) {
  var d = payload.data || {};
  // Theke-Benachrichtigungen kommen bewusst als reine Data-Message (kein
  // "notification"-Feld, siehe theke-notify-targets.js) - title/body dann
  // aus data.title/data.body statt payload.notification (das es für diese
  // Nachrichten gar nicht gibt).
  const title = (payload.notification && payload.notification.title) || d.title || 'GLSC';
  const options = {
    body: (payload.notification && payload.notification.body) || d.body || '',
    icon: 'icons/icon-192.png',
    data: d,
  };
  self.registration.showNotification(title, options);
});

// Klick auf die Benachrichtigung (Auftrag t.duong 29.12.2026: "khi bấm vào
// thông báo cần chuyển đến đúng trang Theke Check và có dòng thông báo đó
// hiển thị 1 lần nữa") - die native Benachrichtigung verschwindet sonst
// einfach beim Antippen, ohne dass man die ganze Liste gelesen hat. data.
// targetPage kommt vom Server (check-missing-theke.js/notify-vize.js, je
// nach Empfänger-Rolle index.html oder mitarbeiter.html), weil dieser Service
// Worker selbst nicht weiss, ob der Klick von einem Gebietsleiter oder einem
// Vize kommt. Ein schon offenes Fenster wird fokussiert + per postMessage
// informiert; ist keins offen, wird die Zielseite mit denselben Daten im
// Hash neu geöffnet (dieselbe Übergabe-Technik wie bei viewAsToken).
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  var data = event.notification.data || {};
  var targetPage = data.targetPage || 'index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(allClients) {
      for (var i = 0; i < allClients.length; i++) {
        var c = allClients[i];
        if (c.url.indexOf(targetPage) !== -1) {
          c.postMessage({ type: 'theke-notify-click', data: data });
          if ('focus' in c) return c.focus();
        }
      }
      var url = targetPage + '#theke_notify=' + encodeURIComponent(JSON.stringify(data));
      return self.clients.openWindow(url);
    })
  );
});

const CACHE = 'hr-sushi-v9';
const PRECACHE = ['icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).catch(()=>{}));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
  ));
  self.clients.claim();
});

// HTML/JS: immer Netz zuerst (Updates greifen sofort), Cache nur als Offline-Fallback.
// Niemals index.html als Ersatz für andere Dateien liefern.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Produktbilder (Inventur): Cache-first -> sofort geladen + offline-fest,
  // da sich Bilder nie ändern (Dateiname = Artikelnummer).
  if (url.origin === location.origin && url.pathname.includes('/icons/items/')) {
    e.respondWith(
      caches.match(req).then(hit => {
        if (hit) return hit;
        return fetch(req).then(res => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
          }
          return res;
        });
      })
    );
    return;
  }

  // Eigene Dateien (index.html, mitarbeiter.html, sw.js selbst, ...):
  // cache:'no-store' erzwingt eine ECHTE Netzwerk-Anfrage - ohne das würde
  // "network-first" nur die eigene Service-Worker-Cache-Storage umgehen,
  // aber der fetch() könnte trotzdem still aus dem normalen HTTP-Cache des
  // Browsers bedient werden (abhängig von den Cache-Control-Headern von
  // GitHub Pages), sodass Änderungen erst nach Ablauf dieses Caches ankommen.
  // Fremde CDN-Skripte (jsPDF, ExcelJS, Firebase-SDK, Google Fonts, ...)
  // bleiben normal cachebar - deren URLs sind ohnehin versioniert/gepinnt,
  // aendern sich also nie unter derselben Adresse, und profitieren vom
  // normalen Browser-Cache (schneller, weniger Datenverbrauch).
  const isOwn = url.origin === location.origin;
  e.respondWith(
    fetch(req, isOwn ? { cache: 'no-store' } : {}).then(res => {
      if (res && res.ok && isOwn) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
      }
      return res;
    }).catch(() => caches.match(req))
  );
});
