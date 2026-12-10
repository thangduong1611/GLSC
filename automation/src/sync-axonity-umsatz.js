// Ersetzt sync-welo-umsatz.js als Umsatz-Quelle für filiale_umsatz — Welo/
// SuCi-Net wird ab Januar 2027 firmenweit abgeschaltet (Auftrag t.duong
// 10.12.2026), der CSV-Export fällt dann komplett weg.
//
// Liest pro Filiale die Karte "Umsätze der letzten 12 Monate" auf der
// Axonity-Seite "Umsätze" (derselbe Tab, den sync-axonity-produktion.js schon
// für die 30-Tage-Zahl liest) — ein ApexCharts-Liniendiagramm mit einem
// Datenpunkt pro Kalendermonat. Die Werte stehen NICHT als Text im DOM,
// sondern nur im Tooltip, der beim Hover erscheint — darum wird für jeden
// der 12 Monate programmatisch über den jeweiligen Datenpunkt gehovert und
// der Tooltip-Text gelesen (per Diagnose-Skript verifiziert, Stand 10.12.2026:
// der mit der "Baunatal"-Berichtsvorlage (Letzter Monat) unabhängig
// gegengeprüfte Wert stimmte exakt überein — 39.867,00 €).
//
// Eigenheit der Tooltip-Hover-Erkennung: hovert man exakt über die x-Position
// der Achsenbeschriftung von Monat N, zeigt ApexCharts (aus bisher unbekanntem
// Grund, reproduzierbar) den Tooltip für Monat N-1 an. Der Fix: für Monat N
// wird stattdessen über die x-Position von Monat N+1 gehovert (für den
// letzten Monat per Extrapolation um den Kategorie-Abstand). Trotzdem wird
// der zurückgegebene Tooltip-Monatstext IMMER gegen den erwarteten Monat
// geprüft (parseMonthLabel + Vergleich) — stimmt er nicht überein (z.B. weil
// sich das Timing/Layout mal ändert), wird dieser einzelne Monat
// übersprungen statt eine falsche Zahl in die falsche Periode zu schreiben.
//
// Schreibt NUR das Feld "umsatz" (+ periode/marktNr/region/source) nach
// filiale_umsatz — Personalkosten/Ertrag/Produktivität/Qualität/Kundengruppe/
// TM kommen aus Welo-eigenen Controlling-Berechnungen, die in Axonity nirgends
// gefunden wurden (Informationen-Tab, Reports/Berichtsvorlagen, Monatsbericht-
// Tab alle geprüft, keine dieser Kennzahlen vorhanden). Woher diese Felder
// nach der Welo-Abschaltung kommen, ist noch offen (Auftrag t.duong
// 10.12.2026: "erstmal Umsatz, Personalkosten/Ertrag später") — alte, von
// sync-welo-umsatz.js geschriebene Werte für vergangene Perioden bleiben
// wegen {merge:true} unangetastet stehen, werden nur nicht mehr aktualisiert.
//
// Braucht Playwright + Chromium (dieselbe Axonity-Session wie sync-axonity-
// produktion.js — AXONITY_USER/AXONITY_PASSWORD aus der .env).
require('dotenv').config();
const { chromium } = require('playwright');
const { getDb, admin } = require('./firestore-client');
const { getGebietsleiterName, resolveRegion } = require('./branches');
const { writeSyncStatus } = require('./sync-status');

const FAIL_RATE_ERROR_THRESHOLD = 0.3;
const SYNC_KEY = 'umsatz-axonity';
const BASE_URL = process.env.AXONITY_BASE_URL || 'https://sck.sushi-circle.de';
const USER = process.env.AXONITY_USER;
const PASSWORD = process.env.AXONITY_PASSWORD;
const COLLECTION = 'filiale_umsatz';
const RETRIES_PER_MARKT = 2;
const RETRIES_STARTUP = 2;

const GERMAN_MONTHS = {
  Jan: 1, Feb: 2, 'Mär': 3, Apr: 4, Mai: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Okt: 10, Nov: 11, Dez: 12,
};

async function withRetry(fn, retries, label) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (attempt > 0) console.log(`  Retry ${attempt} (${label})…`);
      return await fn();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function parseGermanNumber(raw) {
  if (raw == null || raw === '') return null;
  const n = parseFloat(String(raw).replace(/[€\s]/g, '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// "Jan. 26" -> "2026-01". Zweistelliges Jahr, 2000+ angenommen (Axonity
// zeigt grundsätzlich nur die letzten 12 Monate, also nie vor 2025/2026
// relevant).
function parseMonthLabel(label) {
  const m = /^([A-ZÄÖÜ][a-zäöü]{2,3})\.\s*(\d{2})$/.exec((label || '').trim());
  if (!m) return null;
  const monthNr = GERMAN_MONTHS[m[1]];
  if (!monthNr) return null;
  const year = 2000 + parseInt(m[2], 10);
  return `${year}-${String(monthNr).padStart(2, '0')}`;
}

async function login(page) {
  await page.goto(`${BASE_URL}/signin`);
  await page.locator('input[name="username"]').fill(USER);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/signin'), { timeout: 15000 });
}

// Identisch zu sync-axonity-produktion.js's listMarkets() — siehe dort für
// die ausführliche Begründung der einzelnen Schritte (Gebietsleiter-Filter,
// Zeilen-pro-Seite). Hier bewusst dupliziert statt in ein gemeinsames Modul
// ausgelagert, um das bestehende, bereits produktiv laufende Skript nicht
// anzufassen.
async function listMarkets(page) {
  await page.goto(`${BASE_URL}/markets/`);
  await page.locator('table tbody tr').first().waitFor({ timeout: 15000 });

  const gebietsleiterFilter = page.locator('th', { hasText: 'Gebietsleiter' }).locator('.mud-select').last();
  const options = page.locator('[role="option"]');
  await gebietsleiterFilter.click();
  await page.waitForTimeout(400);
  if ((await options.count()) === 0) {
    await gebietsleiterFilter.click();
    await page.waitForTimeout(400);
  }
  await page.getByRole('option', { name: getGebietsleiterName(), exact: true }).click();
  await page.waitForTimeout(800);
  await page.locator('table tbody tr').first().waitFor({ timeout: 15000 });

  // Seit kurzem matcht dieser Selektor mehrere Elemente auf der Seite (live
  // beim ersten Lauf dieses Skripts am 10.12.2026 entdeckt, in
  // sync-axonity-produktion.js noch nicht nötig) — die meisten davon
  // unsichtbare Duplikate (".last()" traf genau so ein unsichtbares
  // Element und lief in einen Timeout). ":visible" filtert auf das eine
  // tatsächlich klickbare.
  const perPageSelect = page.locator('.mud-table-pagination-select:visible').first();
  await perPageSelect.click();
  await page.waitForTimeout(400);
  if ((await options.count()) === 0) {
    await perPageSelect.click();
    await page.waitForTimeout(400);
  }
  await options.last().click();
  await page.waitForTimeout(500);
  await page.locator('table tbody tr').first().waitFor({ timeout: 15000 });

  const rows = await page.locator('table tbody tr').all();
  const markets = [];
  for (const row of rows) {
    const link = row.locator('a[href^="/markets/"]');
    if ((await link.count()) === 0) continue; // z.B. eine Fußzeile ohne echten Filial-Link
    const cells = row.locator('td');
    const marktNr = (await cells.nth(0).innerText()).trim();
    const standort = (await cells.nth(1).innerText()).trim();
    const href = await link.first().getAttribute('href');
    if (marktNr && href) markets.push({ marktNr, standort, href });
  }

  if (markets.length === 0 || markets.length > 40) {
    throw new Error(`Unerwartete Anzahl Filialen nach Gebietsleiter-Filter: ${markets.length} (erwartet ~20-30) — Filter vermutlich nicht angewendet.`);
  }
  return markets;
}

async function openUebersicht(page, href) {
  await page.goto(`${BASE_URL}${href}`);
  const umsaetzeLink = page.getByRole('link', { name: /Umsätze/ }).first();
  const heading12 = page.locator('h4', { hasText: '12 Monate' });
  await umsaetzeLink.click();
  try {
    await heading12.waitFor({ timeout: 3000 });
  } catch {
    await umsaetzeLink.click();
    await heading12.waitFor({ timeout: 15000 });
  }
}

// Liest die 12 Monatswerte aus der "letzten 12 Monate"-Karte per Tooltip-
// Hover (siehe Kommentar oben für die Index-Verschiebung). Monate, deren
// Tooltip nicht zum erwarteten Label passt (oder leer bleibt), werden
// einzeln übersprungen statt eine falsche Periode zu schreiben.
async function readMonatsUmsaetze(page) {
  const canvas = page.locator('.apexcharts-canvas').first();
  const svg = canvas.locator('svg.apexcharts-svg');
  const box = await svg.boundingBox();
  if (!box) return [];

  const xaxisLabels = await canvas.locator('.apexcharts-xaxis-texts-g text').evaluateAll((els) =>
    els.map((e) => ({ text: e.textContent.trim(), x: parseFloat(e.getAttribute('x')) }))
  );
  if (xaxisLabels.length < 2) return [];
  const spacing = xaxisLabels[1].x - xaxisLabels[0].x;

  const out = [];
  await page.mouse.move(5, 5);
  await page.waitForTimeout(200);

  for (let i = 0; i < xaxisLabels.length; i++) {
    const expectedLabel = xaxisLabels[i].text;
    const periode = parseMonthLabel(expectedLabel);
    if (!periode) continue;

    const hoverX = i + 1 < xaxisLabels.length ? xaxisLabels[i + 1].x : xaxisLabels[i].x + spacing;
    const px = box.x + hoverX;
    const py = box.y + box.height * 0.3;
    await page.mouse.move(5, 5);
    await page.waitForTimeout(120);
    await page.mouse.move(px, py, { steps: 10 });
    await page.waitForTimeout(450);

    const tooltip = page.locator('.apexcharts-tooltip').first();
    if ((await tooltip.count()) === 0) continue;
    const text = await tooltip.innerText();
    const lines = text.split('\n');
    if (lines[0] !== expectedLabel) continue; // Tooltip zeigte nicht den erwarteten Monat — überspringen statt raten
    const prodLine = lines.find((l) => l.startsWith('Produktion'));
    const umsatz = prodLine ? parseGermanNumber(prodLine.split(':').pop()) : null;
    if (umsatz == null) continue;
    out.push({ periode, umsatz });
  }
  return out;
}

async function scrapeOneMarkt(page, markt) {
  await openUebersicht(page, markt.href);
  return readMonatsUmsaetze(page);
}

async function main() {
  if (!USER || !PASSWORD) {
    throw new Error('AXONITY_USER / AXONITY_PASSWORD fehlen in der .env-Datei.');
  }

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const db = getDb();

  try {
    console.log('Login bei Axonity…');
    await withRetry(() => login(page), RETRIES_STARTUP, 'Login');

    console.log('Lade Filialliste…');
    const markets = await withRetry(() => listMarkets(page), RETRIES_STARTUP, 'Filialliste');
    console.log(`${markets.length} Filialen gefunden.`);

    const allRows = [];
    const failedBranches = [];

    for (const markt of markets) {
      let lastErr = null;
      let ok = false;
      for (let attempt = 0; attempt <= RETRIES_PER_MARKT && !ok; attempt++) {
        try {
          if (attempt > 0) console.log(`  Retry ${attempt} für ${markt.marktNr} (${markt.standort})…`);
          const monate = await scrapeOneMarkt(page, markt);
          if (!monate.length) throw new Error('0 Monatswerte gelesen — Seitenstruktur vermutlich geändert.');
          monate.forEach((m) => allRows.push({ marktNr: markt.marktNr, ...m }));
          console.log(`  ✓ ${markt.marktNr} ${markt.standort}: ${monate.length} Monate (zuletzt ${monate[monate.length - 1].periode}: ${monate[monate.length - 1].umsatz} €)`);
          ok = true;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!ok) {
        console.error(`  ✗ ${markt.marktNr} (${markt.standort}) übersprungen:`, lastErr.message);
        failedBranches.push({ marktNr: markt.marktNr, standort: markt.standort, error: lastErr.message });
      }
    }

    const batch = db.batch();
    const now = admin.firestore.FieldValue.serverTimestamp();
    allRows.forEach((r) => {
      const ref = db.collection(COLLECTION).doc(`${r.marktNr}_${r.periode}`);
      batch.set(
        ref,
        {
          marktNr: r.marktNr,
          periode: r.periode,
          umsatz: r.umsatz,
          region: resolveRegion(r.marktNr),
          source: 'axonity',
          updatedAt: now,
        },
        { merge: true }
      );
    });
    await batch.commit();
    console.log(`✓ ${allRows.length} Filiale/Monat-Datensätze in "${COLLECTION}" geschrieben.`);

    const failRate = markets.length ? failedBranches.length / markets.length : 0;
    const status = failedBranches.length === 0 ? 'ok' : (failRate > FAIL_RATE_ERROR_THRESHOLD ? 'error' : 'warn');
    const message = status === 'ok'
      ? `${markets.length - failedBranches.length}/${markets.length} Filialen erfolgreich.`
      : `${failedBranches.length}/${markets.length} Filialen fehlgeschlagen` + (status === 'error' ? ' — evtl. hat sich die Axonity-Seitenstruktur geändert.' : ' (vereinzelte Ausfälle).');
    await writeSyncStatus(db, SYNC_KEY, {
      status, message, total: markets.length, succeeded: markets.length - failedBranches.length, failed: failedBranches.length, failedDetails: failedBranches,
    });
    if (status !== 'ok') console.warn(`⚠️ ${message}`);
  } catch (err) {
    await writeSyncStatus(db, SYNC_KEY, { status: 'error', message: 'Sync komplett fehlgeschlagen: ' + err.message }).catch(() => {});
    throw err;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('✗ Sync fehlgeschlagen:', err.message);
  process.exitCode = 1;
});
