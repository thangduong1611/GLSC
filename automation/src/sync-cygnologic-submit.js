// Erstellt eine ECHTE Reklamation im Cygnologic Hub — nur nachdem ein
// Manager im Assistenten (index.html, Panel "📦 Cygnologic-Reklamation
// Assistent") die Vorschau aus sync-cygnologic-lookup.js geprüft (ggf. die
// deutsche Notiz angepasst) und seine Freigabe bestätigt hat
// (cygnologic_matches/{id}.confirmedSelection) — genau dasselbe Muster wie
// bei sync-schwan-submit.js: nie automatisch über ein externes System
// hinweg schreiben, immer mit expliziter Freigabe pro Meldung.
//
// Aufruf: node src/sync-cygnologic-submit.js <reportId>
//
// confirmedSelection-Form (von index.html geschrieben):
// { finalNote: '...' }   // einziges Feld, das der Client schreiben darf
// (Auftrag, Artikel, Menge, Grund stehen schon fest — der Mitarbeiter hat
// sie beim Melden in mitarbeiter.html selbst aus dem echten Cygnologic-
// Katalog gewählt, siehe cygnologic_orders; hier gibt es nichts zu raten).
//
// Seit 04.12.2026: Login per Masterzugang direkt im Cygnologic Hub (sieht
// alle Filialen) statt Login im Kartoffel-Kuhn-Webshop der jeweiligen
// Filiale + SSO — siehe cygnologic-client.js.
require('dotenv').config();
const path = require('path');
const { chromium } = require('playwright');
const { getDb, admin } = require('./firestore-client');
const cyg = require('./cygnologic-client');

async function main() {
  const reportId = process.argv[2];
  if (!reportId) throw new Error('Aufruf: node src/sync-cygnologic-submit.js <reportId>');

  const db = getDb();
  const matchRef = db.collection('cygnologic_matches').doc(reportId);
  const matchDoc = await matchRef.get();
  if (!matchDoc.exists) throw new Error(`cygnologic_matches/${reportId} existiert nicht — zuerst sync-cygnologic-lookup.js laufen lassen.`);
  const match = matchDoc.data();
  const sel = match.confirmedSelection;
  if (!sel) throw new Error(`cygnologic_matches/${reportId}.confirmedSelection fehlt — Manager muss im Assistenten erst freigeben.`);
  if (match.status === 'submitted') throw new Error(`cygnologic_matches/${reportId} wurde bereits eingereicht (submittedAt: ${match.submittedAt}) — kein zweites Mal senden.`);
  if (!match.marktNr || !match.auftragNr || !match.items || !match.items.length) {
    throw new Error(`cygnologic_matches/${reportId} ist unvollständig (marktNr/auftragNr/items fehlen).`);
  }

  const masterCred = await cyg.loadMasterCreds();

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 1200 } });
  try {
    console.log('Login im Cygnologic Hub (Masterzugang) …');
    await cyg.loginMaster(page, masterCred);
    const hub = page;
    console.log('Filiale wählen (', match.marktNr, ') …');
    await cyg.startNewReklamationForMarktNr(hub, match.marktNr);

    console.log('Auftrag wählen (#' + match.auftragNr + ') …');
    await cyg.selectAuftrag(hub, match.auftragNr);

    for (const item of match.items) {
      console.log('Artikel auswählen:', item.artikelCode, 'Menge', item.menge, 'Grund', item.grund);
      await cyg.selectArtikel(hub, item.artikelCode);
      await cyg.setMenge(hub, item.menge);
      await cyg.selectGrund(hub, item.grund);
    }

    console.log('Weiter zu Fotos …');
    await cyg.goToFotos(hub);

    const byCode = {};
    match.items.forEach((it) => { byCode[it.artikelCode] = it; });
    let done = false;
    for (let i = 0; i < match.items.length && !done; i++) {
      const current = await cyg.currentFotoStepArtikel(hub);
      const item = (current.code && byCode[current.code]) || match.items[i];
      console.log('  Fotos hochladen für', item.artikelCode, '…');
      // etikettFoto (Lieferschein) ist seit 17.12.2026 EIN geteiltes Foto für
      // die ganze Meldung (match.etikettFoto), nicht mehr pro Artikel - wird
      // hier für JEDEN Artikel erneut hochgeladen, weil der Cygnologic Hub
      // selbst weiterhin pro Artikel ein eigenes Etikettfoto-Feld zeigt
      // (live bestätigt, siehe cygnologic-client.js).
      done = await cyg.uploadFotosForCurrentArticleAndContinue(hub, {
        produktFotoDataUrl: item.produktFoto || null,
        etikettFotoDataUrl: match.etikettFoto || item.etikettFoto || null,
      });
    }
    if (!done) throw new Error('Zusammenfassung wurde nach dem Foto-Upload nicht erreicht.');

    const finalNote = sel.finalNote || match.translatedNote || '';
    if (finalNote) {
      console.log('Notiz setzen …');
      await cyg.setNotiz(hub, finalNote);
    }

    if (process.env.CYGNOLOGIC_DRY_RUN === '1') {
      console.log('CYGNOLOGIC_DRY_RUN=1 gesetzt — breche VOR "Reklamation einreichen" ab, nichts wird angelegt.');
      await hub.screenshot({ path: path.join(__dirname, '..', 'output', `cygnologic-dry-run-${reportId}.png`), fullPage: true });
      await browser.close();
      return;
    }

    console.log('Reklamation einreichen …');
    await cyg.submitReklamation(hub);

    const now = admin.firestore.FieldValue.serverTimestamp();
    await matchRef.set({ status: 'submitted', submittedAt: now }, { merge: true });
    await db.collection('cygnologic_reports').doc(reportId).set({ status: 'gemeldet', gemeldetAt: new Date().toISOString() }, { merge: true });
    console.log('✓ Reklamation erstellt und in Firestore vermerkt.');
  } catch (err) {
    console.error('FEHLER beim Einreichen:', err.message);
    await matchRef.set({ status: 'submit_error', submitError: err.message }, { merge: true }).catch(() => {});
    throw err;
  } finally {
    await browser.close();
  }
}

module.exports = { main };
if (require.main === module) {
  main().catch((err) => { console.error('FEHLER:', err); process.exit(1); });
}
