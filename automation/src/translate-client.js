// Google Cloud Translation API (v2) — ersetzt seit 16.12.2026 (Auftrag
// t.duong) die Gemini-Übersetzung in sync-cygnologic-lookup.js. Grund:
// GEMINI_API_KEY läuft im kostenlosen Tarif auf nur 20 Requests/Tag UND
// teilt sich dieses Kontingent mit claude-vision.js (Foto-Erkennung,
// gleicher Key, gleiches Modell) — das Kontingent war dadurch regelmäßig
// schon mittags aufgebraucht (live beobachtet 14.12.2026, Markt 402207).
// Cloud Translation läuft im selben GCP-Projekt (glsc-eabb6), dessen
// Billing bereits aktiv ist, und ist bis 500.000 Zeichen/Monat kostenlos —
// für ein paar kurze Notizen/Tag weit ausreichend. Auth über
// Application Default Credentials (dieselbe Service-Account-Kette wie
// firestore-client.js) — kein neuer API-Key nötig.
const { Translate } = require('@google-cloud/translate').v2;

let client = null;
function getClient() {
  if (!client) client = new Translate({ projectId: process.env.FIREBASE_PROJECT_ID });
  return client;
}

async function translateToGerman(text) {
  if (!text || !text.trim()) return '';
  try {
    const [translated] = await getClient().translate(text, { to: 'de' });
    return (translated || text).trim();
  } catch (err) {
    console.warn('  Übersetzung fehlgeschlagen, Original wird übernommen:', err.message);
    return text;
  }
}

module.exports = { translateToGerman };
