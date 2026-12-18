// Bereitet offene Cygnologic-Meldungen (cygnologic_reports, aus
// mitarbeiter.html) für den Assistenten (index.html) vor: übersetzt die
// Mitarbeiter-Notiz natürlich ins Deutsche und schreibt eine Vorschau nach
// cygnologic_matches/{reportId}.
//
// Anders als bei Schwan (sync-schwan-lookup.js) ist hier KEIN Playwright
// nötig und wird auch keines gestartet: der Mitarbeiter hat Auftrag,
// Artikel, Menge und Reklamationsgrund bereits selbst aus dem echten
// Cygnologic-Cache (cygnologic_orders, siehe sync-cygnologic-orders.js)
// ausgewählt — es gibt nichts zu erraten oder gegen die fremde Seite zu
// prüfen. Dieser Schritt übersetzt nur den freien Text.
//
// Läuft sowohl manuell (Knopf "🔄 Übersetzungen neu laden" im Assistenten,
// requireManager) als auch automatisch 1x/Tag um 16:00 (Cloud Scheduler →
// /internal/cygnologic-lookup-scheduled, server.js) — beide rufen exakt
// dasselbe Skript auf.
require('dotenv').config();
const { getDb, admin } = require('./firestore-client');
// Seit 16.12.2026 (Auftrag t.duong): Google Cloud Translation API statt
// Gemini — Gemini-Kontingent (20 Requests/Tag, kostenloser Tarif) war
// regelmäßig schon mittags aufgebraucht, u.a. weil es sich mit
// claude-vision.js (Foto-Erkennung) denselben Key/dasselbe Kontingent
// teilt. Details siehe translate-client.js.
const { translateToGerman } = require('./translate-client');

async function main() {
  const db = getDb();
  const now = admin.firestore.FieldValue.serverTimestamp();

  const snap = await db.collection('cygnologic_reports').where('status', '==', 'offen').get();
  console.log(`${snap.size} offene Cygnologic-Meldung(en) gefunden.`);
  if (snap.empty) return;

  for (const doc of snap.docs) {
    const v = doc.data();
    try {
      console.log(`\n→ ${doc.id} (${v.filiale}, Auftrag #${v.auftragNr}) …`);
      const translatedNote = await translateToGerman(v.note || '');
      await db.collection('cygnologic_matches').doc(doc.id).set({
        reportId: doc.id,
        empId: v.empId || null, empName: v.empName || null,
        filiale: v.filiale || null, region: v.region || null, marktNr: v.marktNr || null,
        auftragNr: v.auftragNr || null, auftragDatum: v.auftragDatum || null,
        // etikettFoto (Lieferschein) ist seit 17.12.2026 EIN geteiltes Foto für
        // die ganze Meldung statt pro Artikel (siehe mitarbeiter.html, cygSubmit).
        etikettFoto: v.etikettFoto || null,
        items: v.items || [],
        originalNote: v.note || '',
        translatedNote,
        status: 'ready_for_review',
        checkedAt: now,
        // Ein evtl. vorheriger Submit-Fehlversuch (sync-cygnologic-submit.js)
        // darf nach einem erfolgreichen Neu-Laden nicht als stiller Karteileiche
        // stehen bleiben — sonst zeigt der Assistent eine alte, längst
        // überholte Fehlermeldung neben "Übersetzungen aktualisiert." an
        // (live beobachtet: Markt 402205, submitError aus vorherigem Versuch
        // blieb nach erneutem Laden sichtbar).
        submitError: admin.firestore.FieldValue.delete(),
        lookupError: admin.firestore.FieldValue.delete(),
      }, { merge: true });
      console.log('  ✓ Vorschau gespeichert.');
    } catch (err) {
      console.error(`  ✗ ${doc.id} fehlgeschlagen:`, err.message);
      await db.collection('cygnologic_matches').doc(doc.id).set({
        reportId: doc.id, filiale: v.filiale || null, region: v.region || null,
        status: 'lookup_error', lookupError: err.message, checkedAt: now,
      }, { merge: true }).catch(() => {});
    }
  }
  console.log('\n✓ Fertig.');
}

module.exports = { main, translateToGerman };
if (require.main === module) {
  main().catch((err) => { console.error('FEHLER:', err); process.exit(1); });
}
