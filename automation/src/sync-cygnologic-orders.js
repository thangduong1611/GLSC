// Liest pro Filiale die jüngsten Aufträge + deren Artikelkatalog aus dem
// Cygnologic Hub und schreibt sie als Cache nach cygnologic_orders/{marktNr}
// — rein lesend, erstellt/ändert/sendet nichts auf Cygnologic. Grundlage
// dafür, dass Mitarbeiter in mitarbeiter.html den echten Auftrag + Artikel
// selbst auswählen können, ohne dass bei jeder Meldung live eingeloggt
// werden müsste.
//
// Seit 04.12.2026 (Auftrag t.duong): EIN Masterzugang-Login direkt im
// Cygnologic Hub statt 31 Einzel-Logins über den Kartoffel-Kuhn-Webshop —
// der Masterzugang sieht alle Filialen (siehe cygnologic-client.js,
// loginMaster/getFilialeKundenMap/openAuftragWahlForMarktNr). Dadurch jetzt
// nur noch 1 echter Login statt 31 pro Lauf — die alte, namentliche
// 31-Konten-Datei (secrets/kartoffel-kuhn-webshop.json) wird nur noch für
// den Anzeigenamen je Filiale gelesen (kein Login mehr damit), bleibt aber
// als Fallback bestehen, falls der Masterzugang je wegfällt.
//
// Läuft 1x/Tag früh morgens (Cloud Scheduler → /internal/cygnologic-orders-
// sync, server.js). Zusätzlich manuell nachstoßbar über den Assistenten in
// index.html: pro Filiale ("🔄 Aktualisieren"-Knopf, node
// src/sync-cygnologic-orders.js <marktNr>) ODER für die ganze aktive Region
// auf einmal ("🔄 Alle Filialen der Region aktualisieren", node
// src/sync-cygnologic-orders.js <ost|west>) — kein Argument = alle 31
// Filialen beider Regionen (Cloud-Scheduler-Fall).
//
// Bug gefunden 22.12.2026 (t.duong): der alte Masterzugang
// (t.duong@sushi-circle.de) sah in Schritt 0 (Filiale wählen) nur 16 der 31
// Filialen — praktisch die ganze Region West fehlte komplett ("Keine
// Filialen gefunden" bei Suche nach z.B. 402302), live bestätigt per
// Playwright-Diagnose, nicht nur eine Vermutung. Der neue Masterzugang
// (m.ullrich@sushi-circle.de) sieht alle 31 unserer Filialen PLUS ~40
// weitere, die nicht zu unserem Gebiet gehören — unschädlich, weil
// marktNrs oben ohnehin nur aus unserer eigenen 31er-Liste
// (kartoffel-kuhn-webshop.json) kommt, die fremden Filialen werden nie
// angefragt.
//
// Artikel-Katalog wird nur für die ersten ORDERS_PER_STORE Aufträge
// gelesen (neueste zuerst, wie vom Hub geliefert) — Mitarbeiter melden
// Probleme praktisch immer an frischen Lieferungen, ältere Aufträge
// bräuchten unverhältnismäßig mehr Laufzeit für wenig Nutzen.
require('dotenv').config();
const { chromium } = require('playwright');
const { getDb, admin } = require('./firestore-client');
const cyg = require('./cygnologic-client');
const { resolveRegion } = require('./branches');

const ORDERS_PER_STORE = parseInt(process.env.CYGNOLOGIC_ORDERS_PER_STORE || '8', 10);

async function syncOneStore(db, hub, marktNr, markt) {
  console.log(`\n→ ${marktNr} (${markt || '?'}) …`);
  try {
    await cyg.startNewReklamationForMarktNr(hub, marktNr);
    const auftraege = await cyg.readAuftragCandidates(hub);
    console.log(`  ${auftraege.length} Auftrag(e) gefunden, lese Artikel für die ersten ${Math.min(ORDERS_PER_STORE, auftraege.length)} …`);

    const orders = [];
    const slice = auftraege.slice(0, ORDERS_PER_STORE);
    for (let i = 0; i < slice.length; i++) {
      const a = slice[i];
      try {
        await cyg.selectAuftrag(hub, a.auftragNr);
        const artikel = await cyg.readArtikelCandidates(hub);
        orders.push({ auftragNr: a.auftragNr, datum: a.datum, status: a.status, artikel });
      } catch (err) {
        console.warn(`    – Auftrag ${a.auftragNr}: ${err.message}`);
      }
      if (i === slice.length - 1) break; // letzter Auftrag — kein erneutes Anwählen mehr nötig
      // "Zurück" führt bei Masterzugang-Konto von Artikel-Wahl (Schritt 2)
      // live bestätigt IMMER zu Schritt 0 ("Filiale wählen") statt zu
      // Schritt 1 ("Auftrag wählen") derselben Filiale — anders als beim
      // alten Einzelkonto-Flow (dort gibt es gar kein Schritt 0, daher
      // bleibt goBackToAuftragWahl() dort unverändert gültig). Deshalb hier
      // für jeden weiteren Auftrag die Filiale neu anwählen statt "Zurück"
      // zu nutzen — AUCH nach einem Fehler (live beobachtet an Filiale
      // 402205: wenn selectAuftrag() wegen eines Lade-Timings fehlschlägt,
      // bleibt die Seite sonst im selben halb-geladenen Zustand stehen und
      // JEDER weitere Auftrag derselben Filiale schlägt dann ebenfalls fehl,
      // statt dass sich nur der eine betroffene Auftrag meldet).
      try {
        await cyg.startNewReklamationForMarktNr(hub, marktNr);
      } catch (navErr) {
        console.warn(`    – Filiale ${marktNr} neu anwählen fehlgeschlagen: ${navErr.message}`);
        break;
      }
    }

    await db.collection('cygnologic_orders').doc(marktNr).set({
      markt: markt || null,
      region: resolveRegion(marktNr),
      orders,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
      syncError: null,
    }, { merge: true });
    console.log(`  ✓ ${orders.length} Auftrag/Artikel-Satz(e) gespeichert.`);
  } catch (err) {
    console.error(`  ✗ ${marktNr} fehlgeschlagen:`, err.message);
    await db.collection('cygnologic_orders').doc(marktNr).set({
      markt: markt || null, region: resolveRegion(marktNr),
      syncError: err.message, syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(() => {});
  }
}

async function main() {
  // Drittes Argument neben "kein Arg" (alle 31) und "eine Kostenstelle":
  // ein Regionscode ('ost'/'west') synchronisiert nur die Filialen dieser
  // Region — für den "🔄 Alle Filialen der Region aktualisieren"-Knopf in
  // index.html (Auftrag t.duong 22.12.2026), ohne bei jedem Klick alle 31
  // Filialen beider Regionen laufen zu lassen.
  const arg = process.argv[2] || null;
  const onlyRegion = (arg === 'ost' || arg === 'west') ? arg : null;
  const onlyMarktNr = (arg && !onlyRegion) ? arg : null;
  const db = getDb();

  // Nur für die Anzeigenamen (markt) — kein Login mehr damit, siehe oben.
  const nameByMarktNr = await cyg.loadAllCreds().then(
    (creds) => Object.fromEntries(Object.entries(creds).map(([k, v]) => [k, v.markt])),
    () => ({}),
  );
  const masterCred = await cyg.loadMasterCreds();
  let marktNrs = onlyMarktNr ? [onlyMarktNr] : Object.keys(nameByMarktNr);
  if (onlyRegion) marktNrs = marktNrs.filter((nr) => resolveRegion(nr) === onlyRegion);

  console.log(`Synchronisiere Cygnologic-Aufträge für ${marktNrs.length} Filiale(n) (Masterzugang) …`);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await cyg.loginMaster(page, masterCred);
    for (const marktNr of marktNrs) {
      await syncOneStore(db, page, marktNr, nameByMarktNr[marktNr]);
    }
  } finally {
    await browser.close();
  }
  console.log('\n✓ Fertig.');
}

module.exports = { main };
if (require.main === module) {
  main().catch((err) => { console.error('FEHLER:', err); process.exit(1); });
}
