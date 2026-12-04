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
// sync, server.js). Zusätzlich manuell pro Filiale nachstoßbar (node
// src/sync-cygnologic-orders.js <marktNr>) über den "🔄 Aktualisieren"-Knopf
// im Assistenten.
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

async function syncOneStore(db, hub, marktNr, markt, kundenMap) {
  console.log(`\n→ ${marktNr} (${markt || '?'}) …`);
  try {
    await cyg.openAuftragWahlForMarktNr(hub, marktNr, kundenMap);
    const auftraege = await cyg.readAuftragCandidates(hub);
    console.log(`  ${auftraege.length} Auftrag(e) gefunden, lese Artikel für die ersten ${Math.min(ORDERS_PER_STORE, auftraege.length)} …`);

    const orders = [];
    for (const a of auftraege.slice(0, ORDERS_PER_STORE)) {
      try {
        await cyg.selectAuftrag(hub, a.auftragNr);
        const artikel = await cyg.readArtikelCandidates(hub);
        orders.push({ auftragNr: a.auftragNr, datum: a.datum, status: a.status, artikel });
        await cyg.goBackToAuftragWahl(hub);
      } catch (err) {
        console.warn(`    – Auftrag ${a.auftragNr}: ${err.message}`);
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
  const onlyMarktNr = process.argv[2] || null;
  const db = getDb();

  // Nur für die Anzeigenamen (markt) — kein Login mehr damit, siehe oben.
  const nameByMarktNr = await cyg.loadAllCreds().then(
    (creds) => Object.fromEntries(Object.entries(creds).map(([k, v]) => [k, v.markt])),
    () => ({}),
  );
  const masterCred = await cyg.loadMasterCreds();
  const marktNrs = onlyMarktNr ? [onlyMarktNr] : Object.keys(nameByMarktNr);

  console.log(`Synchronisiere Cygnologic-Aufträge für ${marktNrs.length} Filiale(n) (Masterzugang) …`);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await cyg.loginMaster(page, masterCred);
    const kundenMap = await cyg.getFilialeKundenMap(page);
    for (const marktNr of marktNrs) {
      await syncOneStore(db, page, marktNr, nameByMarktNr[marktNr], kundenMap);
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
