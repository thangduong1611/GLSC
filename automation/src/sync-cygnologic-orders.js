// Liest pro Filiale (31 Kartoffel-Kuhn-Webshop-Konten) die jüngsten
// Aufträge + deren Artikelkatalog aus dem Cygnologic Hub und schreibt sie
// als Cache nach cygnologic_orders/{marktNr} — rein lesend, erstellt/
// ändert/sendet nichts auf Cygnologic. Grundlage dafür, dass Mitarbeiter in
// mitarbeiter.html den echten Auftrag + Artikel selbst auswählen können,
// ohne dass bei jeder Meldung live eingeloggt werden müsste.
//
// Läuft 1x/Tag früh morgens (Cloud Scheduler → /internal/cygnologic-orders-
// sync, server.js) — bewusst NICHT mehrfach täglich: 31 echte Logins in ein
// fremdes System sind schon spürbare Last, ein häufigerer Takt sähe zudem
// eher nach automatisiertem Scraping aus als nach normaler Nutzung.
// Zusätzlich manuell pro Filiale nachstoßbar (node src/sync-cygnologic-
// orders.js <marktNr>) über den "🔄 Aktualisieren"-Knopf im Assistenten.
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

async function syncOneStore(db, browser, marktNr, cred) {
  console.log(`\n→ ${marktNr} (${cred.markt}) …`);
  const page = await browser.newPage();
  try {
    await cyg.login(page, cred);
    const hub = await cyg.openCygnologicHub(page);
    await cyg.startNewReklamation(hub);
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
      markt: cred.markt,
      region: resolveRegion(marktNr),
      orders,
      syncedAt: admin.firestore.FieldValue.serverTimestamp(),
      syncError: null,
    }, { merge: true });
    console.log(`  ✓ ${orders.length} Auftrag/Artikel-Satz(e) gespeichert.`);
  } catch (err) {
    console.error(`  ✗ ${marktNr} fehlgeschlagen:`, err.message);
    await db.collection('cygnologic_orders').doc(marktNr).set({
      markt: cred.markt, region: resolveRegion(marktNr),
      syncError: err.message, syncedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(() => {});
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  const onlyMarktNr = process.argv[2] || null;
  const db = getDb();
  const creds = await cyg.loadAllCreds();
  const marktNrs = onlyMarktNr ? [onlyMarktNr] : Object.keys(creds);
  if (onlyMarktNr && !creds[onlyMarktNr]) throw new Error(`Keine Zugangsdaten für Markt ${onlyMarktNr}.`);

  console.log(`Synchronisiere Cygnologic-Aufträge für ${marktNrs.length} Filiale(n) …`);
  const browser = await chromium.launch();
  try {
    for (const marktNr of marktNrs) {
      await syncOneStore(db, browser, marktNr, creds[marktNr]);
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
