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
const { getDb } = require('./firestore-client');
const { writeSyncStatus } = require('./sync-status');
const { collectTokenOwnersForRegion, sendGroupedByLang } = require('./theke-notify-targets');
const { tr } = require('./notify-i18n');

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

async function checkMissingTheke() {
  const db = getDb();
  const { today, missingByRegion } = await findMissingByRegion(db);

  let sent = 0, failed = 0;
  const details = [];

  for (const region of Object.keys(missingByRegion)) {
    const missing = missingByRegion[region];
    if (!missing.length) continue;

    const owners = await collectTokenOwnersForRegion(db, region);
    const totalTokens = new Set(owners.flatMap((o) => o.tokens)).size;
    if (!totalTokens) {
      details.push(`${region}: ${missing.length} Filiale(n) ohne Foto, aber niemand mit registriertem Push-Token in dieser Region`);
      continue;
    }

    const names = missing.map((m) => m.filiale.replace(/^\d{6}:\s*/, ''));
    const list = names.length > 4 ? `${names.slice(0, 4).join(', ')} +${names.length - 4}` : names.join(', ');
    // Jede Sprachgruppe bekommt ihre eigene Übersetzung (notify-i18n.js) -
    // Vize kann jede der 5 App-Sprachen haben, Gebietsleiter de/vi.
    const { sent: s, failed: f } = await sendGroupedByLang(db, owners, (lang) => ({
      title: tr(lang, 'theke_missing_title'),
      body: tr(lang, 'theke_missing_body', { list }),
    }));
    sent += s;
    failed += f;

    details.push(`${region}: ${missing.length} Filiale(n) (${names.join(', ')}) — an ${totalTokens} Gerät(e) gesendet`);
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
