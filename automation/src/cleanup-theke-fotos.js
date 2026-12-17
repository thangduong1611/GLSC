// Theke-Check-Fotos (Schichtbeginn/-ende) werden nach AUFBEWAHRUNG_TAGE
// komplett gelöscht — anders als bei cleanup-krankmeldung.js bleibt hier
// nichts übrig (kein Lohn-/Akte-Grund, das leere Dokument zu behalten),
// sowohl das Cloud-Storage-Objekt als auch das Firestore-Dokument
// verschwinden. Läuft täglich per Cloud Scheduler (theke-foto-cleanup-daily),
// nicht Teil von runAll().
require('dotenv').config();
const { getDb, admin } = require('./firestore-client');

const AUFBEWAHRUNG_TAGE = 180;

async function cleanupThekeFotos() {
  const db = getDb();
  const bucket = admin.storage().bucket();
  const cutoff = new Date(Date.now() - AUFBEWAHRUNG_TAGE * 24 * 60 * 60 * 1000);
  // "date" ist ein 'YYYY-MM-DD'-String — lexikografisch genauso sortierbar
  // wie chronologisch, daher funktioniert ein normaler String-Vergleich.
  const grenze = cutoff.toISOString().slice(0, 10);

  const snap = await db.collection('theke_checks').where('date', '<', grenze).get();

  let geloescht = 0, fehler = 0;
  for (const doc of snap.docs) {
    const d = doc.data();
    const paths = [];
    if (d.marktNr && d.date && d.empId) {
      if (d.open) paths.push(`theke_photos/${d.marktNr}/${d.date}/${d.empId}_open.jpg`);
      if (d.close) paths.push(`theke_photos/${d.marktNr}/${d.date}/${d.empId}_close.jpg`);
    }
    try {
      await Promise.all(paths.map((p) => bucket.file(p).delete({ ignoreNotFound: true })));
      await doc.ref.delete();
      geloescht++;
    } catch (e) {
      fehler++;
      console.warn(`  ✗ ${doc.id}: ${e.message}`);
    }
  }

  console.log(`✓ Theke-Check: ${geloescht} Dokument(e) + Fotos gelöscht (älter als ${AUFBEWAHRUNG_TAGE} Tage), ${fehler} Fehler.`);
  return { geloescht, fehler };
}

module.exports = { cleanupThekeFotos };
if (require.main === module) {
  cleanupThekeFotos().catch((e) => { console.error('✗', e.message); process.exit(1); });
}
