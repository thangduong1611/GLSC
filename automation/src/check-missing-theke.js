// Prüft täglich um 8 Uhr morgens (Cloud Scheduler, siehe server.js /internal/
// check-missing-theke), ob für eine Filiale, die den Theke-Check schon mal
// benutzt hat, HEUTE noch gar kein theke_checks-Dokument existiert — und
// benachrichtigt dann per Push die Vize UND den/die Gebietsleiter der
// betroffenen Region, ohne dass dafür jemand die App öffnen muss (Auftrag
// t.duong 28.12.2026: bisher musste man dafür den "📸 Theke-Kalender"-Tab in
// index.html manuell öffnen, siehe tkComputeFlags() dort).
// 8 Uhr statt abends, weil Schichten hier typischerweise 6-13/14 Uhr laufen:
// fehlt bis 8 Uhr jedes Foto, ist mit hoher Wahrscheinlichkeit niemand zur
// Frühschicht erschienen (krank/vergessen) — der Gebietsleiter soll dann
// direkt anrufen können, statt erst abends davon zu erfahren. "Jede Filiale"
// heißt dabei wirklich "kein einziges Dokument", nicht "jeder Mitarbeiter":
// an Filialen mit mehreren Schichten reicht EIN hochgeladenes Foto (von
// irgendeinem Mitarbeiter), damit diese Filiale nicht als fehlend gilt.
//
// "Hat schon mal benutzt" = dieselbe bewusste Vereinfachung wie in
// tkComputeFlags() (index.html): nur Filialen, für die JEMALS ein
// theke_checks-Dokument existiert, zählen als "aktiv" — sonst würde jede noch
// nicht gestartete/neue Filiale sofort als "fehlt" auftauchen. Prüft NICHT
// gegen den Dienstplan, wer heute überhaupt arbeiten sollte (gleiche
// Vereinfachung, gleicher Grund).
require('dotenv').config();
const { getDb, admin } = require('./firestore-client');
const { writeSyncStatus } = require('./sync-status');

function todayStr() {
  const d = new Date();
  // Berlin-Lokalzeit, nicht UTC (der Cloud-Run-Container läuft in UTC) — sonst
  // würde die Prüfung um 8 Uhr Berliner Zeit je nach Jahreszeit den falschen
  // Tag (UTC-Datum) auswerten.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

async function findMissingByRegion(db) {
  const today = todayStr();

  // Alle jemals benutzten (marktNr -> {filiale, region}) — kleine Projektion
  // reicht, keine Fotos/Hashes nötig.
  const everSnap = await db.collection('theke_checks').select('marktNr', 'filiale', 'region').get();
  const everUsed = new Map(); // marktNr -> {filiale, region}
  everSnap.forEach((doc) => {
    const d = doc.data();
    if (!d.marktNr) return;
    everUsed.set(d.marktNr, { filiale: d.filiale || d.marktNr, region: d.region || null });
  });

  // Heute bereits gemeldete marktNr.
  const todaySnap = await db.collection('theke_checks').where('date', '==', today).select('marktNr').get();
  const presentToday = new Set();
  todaySnap.forEach((doc) => { if (doc.data().marktNr) presentToday.add(doc.data().marktNr); });

  const missingByRegion = {}; // region -> [{marktNr, filiale}]
  everUsed.forEach((info, marktNr) => {
    if (presentToday.has(marktNr)) return;
    const region = info.region || 'ost';
    (missingByRegion[region] = missingByRegion[region] || []).push({ marktNr, filiale: info.filiale });
  });
  Object.keys(missingByRegion).forEach((r) => missingByRegion[r].sort((a, b) => a.filiale.localeCompare(b.filiale)));

  return { today, missingByRegion };
}

async function collectTokensForRegion(db, region) {
  const tokenOwners = []; // {kind:'emp'|'manager', ref, tokens:[...]}

  const vizeSnap = await db.collection('emps').where('region', '==', region).where('vize', '==', true).get();
  vizeSnap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.active === false) return;
    if ((d.fcmTokens || []).length) tokenOwners.push({ kind: 'emp', ref: doc.ref, tokens: d.fcmTokens });
  });

  const mgrSnap = await db.collection('managers').where('regions', 'array-contains', region).get();
  mgrSnap.forEach((doc) => {
    const d = doc.data() || {};
    if ((d.fcmTokens || []).length) tokenOwners.push({ kind: 'manager', ref: doc.ref, tokens: d.fcmTokens });
  });

  return tokenOwners;
}

// Entfernt Tokens, die der Browser/das Gerät gelöscht hat, wieder aus den
// jeweiligen Profilen — gleiches Muster wie notify-vize.js, nur über beide
// Besitzer-Arten (emps + managers) hinweg.
async function pruneInvalidTokens(db, tokenOwners, invalidTokens) {
  if (!invalidTokens.size) return;
  const batch = db.batch();
  tokenOwners.forEach(({ ref, tokens }) => {
    const own = tokens.filter((t) => invalidTokens.has(t));
    if (own.length) batch.update(ref, { fcmTokens: admin.firestore.FieldValue.arrayRemove(...own) });
  });
  await batch.commit().catch(() => {});
}

async function checkMissingTheke() {
  const db = getDb();
  const { today, missingByRegion } = await findMissingByRegion(db);

  let sent = 0, failed = 0;
  const details = [];

  for (const region of Object.keys(missingByRegion)) {
    const missing = missingByRegion[region];
    if (!missing.length) continue;

    const tokenOwners = await collectTokensForRegion(db, region);
    const tokens = [...new Set(tokenOwners.flatMap((o) => o.tokens))];
    if (!tokens.length) {
      details.push(`${region}: ${missing.length} Filiale(n) ohne Foto, aber niemand mit registriertem Push-Token in dieser Region`);
      continue;
    }

    const names = missing.map((m) => m.filiale.replace(/^\d{6}:\s*/, ''));
    const title = `⚠️ Thiếu ảnh Theke (${missing.length} tiệm)`;
    const body = names.length > 4
      ? `${names.slice(0, 4).join(', ')} +${names.length - 4} nữa`
      : names.join(', ');

    const resp = await admin.messaging().sendEachForMulticast({ tokens, notification: { title, body } });
    sent += resp.successCount;
    failed += resp.failureCount;

    const invalid = new Set();
    resp.responses.forEach((r, i) => {
      if (!r.success && r.error && r.error.code === 'messaging/registration-token-not-registered') invalid.add(tokens[i]);
    });
    await pruneInvalidTokens(db, tokenOwners, invalid);

    details.push(`${region}: ${missing.length} Filiale(n) (${names.join(', ')}) — an ${tokens.length} Gerät(e) gesendet`);
  }

  const message = details.length ? details.join(' | ') : `Alle bekannten Filialen haben für ${today} einen Theke-Check-Eintrag.`;
  await writeSyncStatus(db, 'theke-missing-check', { status: 'ok', message, total: sent + failed, succeeded: sent, failed });

  console.log(`✓ Theke-Fehlprüfung (${today}): ${message}`);
  return { today, missingByRegion, sent, failed };
}

module.exports = { checkMissingTheke };
if (require.main === module) {
  checkMissingTheke().catch((e) => { console.error('✗', e.message); process.exit(1); });
}
