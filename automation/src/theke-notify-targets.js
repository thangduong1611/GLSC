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
    if ((d.fcmTokens || []).length) owners.push({ ref: doc.ref, tokens: d.fcmTokens, lang: d.lang || 'vi' });
  });
  const mgrSnap = await db.collection('managers').where('regions', 'array-contains', region).get();
  mgrSnap.forEach((doc) => {
    const d = doc.data() || {};
    if ((d.fcmTokens || []).length) owners.push({ ref: doc.ref, tokens: d.fcmTokens, lang: d.lang || 'de' });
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

// Sendet an alle owners, gruppiert nach ihrer gespeicherten Sprache - jede
// Sprachgruppe bekommt ihren eigenen Titel/Text aus buildMsg(lang).
async function sendGroupedByLang(db, owners, buildMsg) {
  const byLang = {};
  owners.forEach((o) => { (byLang[o.lang] = byLang[o.lang] || []).push(o); });
  let sent = 0;
  let failed = 0;
  const invalid = new Set();
  for (const lang of Object.keys(byLang)) {
    const group = byLang[lang];
    const tokens = [...new Set(group.flatMap((o) => o.tokens))];
    if (!tokens.length) continue;
    const { title, body } = buildMsg(lang);
    const resp = await admin.messaging().sendEachForMulticast({ tokens, notification: { title, body } });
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
