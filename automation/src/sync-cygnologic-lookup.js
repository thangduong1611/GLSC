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
const { callGemini, extractText } = require('./gemini-client');

// Seit 06.12.2026 (Auftrag t.duong): Gemini API statt Anthropic API — rein
// kostenbedingt (Gemini API hat im Gegensatz zu Anthropic einen echten
// kostenlosen Nutzungsrahmen, für diese geringe Häufigkeit — ein paar kurze
// Notizen pro Tag — dauerhaft ausreichend). Fachlich identisch: derselbe
// Übersetzungs-Prompt, dieselbe natürliche (nicht wörtliche) Übersetzung.
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_TRANSLATE_MODEL || 'gemini-3.8-flash';

async function translateToGerman(note) {
  if (!note || !note.trim()) return '';
  if (!API_KEY) return note; // ohne API-Key: Original stehen lassen, Manager übersetzt/bearbeitet selbst im Assistenten
  const prompt = `Übersetze die folgende Mitarbeiter-Notiz zu einer Lieferproblem-Reklamation natürlich ins Deutsche (wie ein Muttersprachler es schreiben würde, nicht wörtlich). Antworte AUSSCHLIESSLICH mit der übersetzten Notiz, keine Erklärung, keine Anführungszeichen:\n\n${note}`;
  try {
    const data = await callGemini(MODEL, API_KEY, { contents: [{ parts: [{ text: prompt }] }] });
    const text = extractText(data);
    return (text || note).trim();
  } catch (err) {
    console.warn('  Übersetzung fehlgeschlagen, Original wird übernommen:', err.message);
    return note;
  }
}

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
