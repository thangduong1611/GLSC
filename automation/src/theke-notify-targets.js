// Gemeinsame Ziel-Ermittlung für Theke-Check-Push-Benachrichtigungen (Vize +
// Gebietsleiter einer Region) - genutzt von check-missing-theke.js (8-Uhr-
// Sammel-Check) UND notify-vize.js (sofortige "Foto da"-Meldung), damit
// beide dieselbe Logik (Token-Sammeln, Sprache je Empfänger, ungültige
// Tokens aufräumen) nicht doppelt implementieren (Auftrag t.duong
// 29.12.2026).
const { admin } = require('./firestore-client');

async function collectTokenOwnersForRegion(db, region) {
  const owners = [];
  const vizeSnap = await db.collection('emps').where('region', '==', region).where('vize', '==', true).get();
  vizeSnap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.active === false) return;
    if ((d.fcmTokens || []).length) owners.push({ ref: doc.ref, tokens: d.fcmTokens, lang: d.lang || 'vi', role: 'vize' });
  });
  const mgrSnap = await db.collection('managers').where('regions', 'array-contains', region).get();
  mgrSnap.forEach((doc) => {
    const d = doc.data() || {};
    if ((d.fcmTokens || []).length) owners.push({ ref: doc.ref, tokens: d.fcmTokens, lang: d.lang || 'de', role: 'manager' });
  });
  return owners;
}

async function pruneInvalidTokens(db, owners, invalidTokens) {
  if (!invalidTokens.size) return;
  const batch = db.batch();
  owners.forEach(({ ref, tokens }) => {
    const own = tokens.filter((t) => invalidTokens.has(t));
    if (own.length) batch.update(ref, { fcmTokens: admin.firestore.FieldValue.arrayRemove(...own) });
  });
  await batch.commit().catch(() => {});
}

// Sendet an alle owners, gruppiert nach gespeicherter Sprache UND Rolle (Vize
// vs. Gebietsleiter) - jede Gruppe bekommt ihren eigenen Titel/Text/Data-
// Payload aus buildMsg(lang, role). Rolle mit rein (seit 29.12.2026, Auftrag
// t.duong): beim Klick auf die Push-Benachrichtigung muss die richtige Seite
// aufgehen (index.html für Gebietsleiter, mitarbeiter.html für Vize) - das
// kann nur hier entschieden werden, nicht mehr clientseitig, weil derselbe
// Service Worker/Scope für beide Apps zuständig ist (siehe sw.js).
async function sendGroupedByLang(db, owners, buildMsg) {
  const byGroup = {};
  owners.forEach((o) => { const k = o.lang + '|' + o.role; (byGroup[k] = byGroup[k] || { lang: o.lang, role: o.role, owners: [] }).owners.push(o); });
  let sent = 0;
  let failed = 0;
  const invalid = new Set();
  for (const key of Object.keys(byGroup)) {
    const { lang, role, owners: group } = byGroup[key];
    const tokens = [...new Set(group.flatMap((o) => o.tokens))];
    if (!tokens.length) continue;
    const { title, body, data } = buildMsg(lang, role);
    // Bewusst eine REINE Data-Message (kein "notification"-Feld), wenn data
    // vorhanden ist: war beide Felder gesetzt, zeigte der Browser die
    // Benachrichtigung teils schon selbst anhand von "notification" an,
    // BEVOR onBackgroundMessage() in sw.js überhaupt lief - dadurch ging
    // data (und damit event.notification.data beim Klick) verloren. Live
    // beobachtet 29.12.2026 (t.duong): Tab wechselte beim Klick korrekt,
    // die rote Fehlliste blieb aber leer, weil data.view fehlte. Mit einer
    // reinen Data-Message läuft onBackgroundMessage() garantiert, und title/
    // body kommen von dort selbst aus data.title/data.body (siehe sw.js).
    const msg = data
      ? { tokens, data: Object.assign({}, data, { title, body }) }
      : { tokens, notification: { title, body } };
    const resp = await admin.messaging().sendEachForMulticast(msg);
    sent += resp.successCount;
    failed += resp.failureCount;
    resp.responses.forEach((r, i) => {
      if (!r.success && r.error && r.error.code === 'messaging/registration-token-not-registered') invalid.add(tokens[i]);
    });
  }
  await pruneInvalidTokens(db, owners, invalid);
  return { sent, failed };
}

module.exports = { collectTokenOwnersForRegion, pruneInvalidTokens, sendGroupedByLang };
