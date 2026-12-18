// Gemeinsame Login- und Formular-Hilfsfunktionen für den Kartoffel-Kuhn-
// Webshop (sushi.schwan-regiofruit.de, Shopware) + den darüber per SSO
// erreichbaren "Cygnologic Hub" (hub.cygnologic.io) für Reklamationen.
// Genutzt von sync-cygnologic-orders.js (nur lesen), sync-cygnologic-
// lookup.js (kein Playwright nötig, siehe dort) und sync-cygnologic-
// submit.js (schreibt eine echte Reklamation — nur nach ausdrücklicher
// Freigabe im Cygnologic-Reklamation-Assistenten in index.html).
//
// Struktur live erkundet (03.12.2026, rein lesend, nie "Reklamation
// einreichen" geklickt):
//  - Login ist ein normales Shopware-Formular (#loginMail/#loginPassword),
//    kein SSO/Keycloak wie bei Schwan-CMS.
//  - Der SSO-Link "Cygnologic Hub (Reklamation)" (button.cygnologic-sso-link)
//    öffnet den Hub in einem NEUEN Tab/Popup, bereits eingeloggt.
//  - Der Hub selbst ist eine 4-Schritte-Wizard-SPA (Auftrag wählen →
//    Artikel wählen → Fotos aufnehmen → Zusammenfassung). Anders als beim
//    Schwan-CMS muss hier NICHTS erraten werden: der Nutzer wählt in der
//    App (mitarbeiter.html) bereits den echten Auftrag + Artikel aus
//    (siehe sync-cygnologic-orders.js-Cache), daher gibt es hier keine
//    Fuzzy-Matching-Logik wie in schwan-client.js.
//  - WICHTIG, live bestätigt: Schritt 3 (Fotos) zeigt bei MEHREREN
//    ausgewählten Artikeln jeden Artikel NACHEINANDER ("Artikel 1 von 2"),
//    nicht alle gleichzeitig. Außerdem ist "Etikettfoto" NICHT bei jedem
//    Artikel Pflicht (z.B. lose Ware wie Kräuter/Gemüse hat keine
//    Etikettfoto-Sektion) — uploadFotosForCurrentArticle() prüft deshalb
//    live, welche Sektionen auf der Seite überhaupt vorhanden sind, statt
//    das fix anzunehmen.
//  - Die Mengen-Eingabe ist KEIN <input>, sondern ein +/- Stepper
//    (button[aria-label="mehr"]/"weniger" + eine .tabular-nums-Anzeige).
//
// Wie bei schwan-client.js gilt: dies ist eine echte fremde Oberfläche,
// kein Test-Mock — nach einem Layout-Update dort können einzelne Selektoren
// (v.a. setMenge/uploadFotosForCurrentArticle, die live am wenigsten oft
// durchgetestet wurden) einen Nachjustierungs-Durchlauf brauchen, genau wie
// bei Schwan schon mehrfach nötig.

const BASE_URL = 'https://sushi.schwan-regiofruit.de/';
const HUB_URL = 'https://hub.cygnologic.io';

// ── Masterzugang (Auftrag t.duong 04.12.2026) ─────────────────────────────
// Ein einzelner Login direkt im Cygnologic Hub (hub.cygnologic.io), der ALLE
// 31 Filialen sieht — ersetzt die bisherigen 31 Einzel-Logins über den
// Kartoffel-Kuhn-Webshop + SSO-Popup. Live bestätigt (04.12.2026, rein
// lesend): "Neue Reklamation" (/complaints/new) zeigt als Schritt 0 eine
// Liste ALLER Filialen (Kostenstelle + Name + eine interne "kKunde"-Zahl);
// ein Klick landet auf genau demselben "Auftrag wählen"-Schritt
// (/complaints/new/step-1?kKunde=<id>), den readAuftragCandidates() usw.
// unten schon für den alten SSO-Flow kennen — ab dort ist der komplette
// restliche Wizard UNVERÄNDERT, nur der Einstieg ist neu. Die alten
// Funktionen (login/openCygnologicHub/startNewReklamation) bleiben
// unangetastet als Fallback bestehen, falls der Masterzugang je wegfällt.
async function loadMasterCreds() {
  const fs = require('fs');
  const path = require('path');
  const localPath = path.join(__dirname, '..', 'secrets', 'cygnologic-master.json');
  if (fs.existsSync(localPath)) return JSON.parse(fs.readFileSync(localPath, 'utf8'));
  const { getSecret } = require('./secrets-client');
  const raw = await getSecret('CYGNOLOGIC_MASTER_CREDS');
  if (!raw) throw new Error('Keine Cygnologic-Masterzugangsdaten gefunden (weder lokale Datei noch Secret Manager "CYGNOLOGIC_MASTER_CREDS").');
  return JSON.parse(raw);
}

async function loginMaster(page, cred) {
  await page.goto(HUB_URL + '/login', { waitUntil: 'networkidle' });
  await page.fill('input[type="email"]', cred.login);
  await page.fill('input[type="password"]', cred.password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1500);
  // page.url() bleibt nach erfolgreichem Login unzuverlässig (SPA-Routing,
  // live beobachtet: enthielt noch kurz "/login" obwohl das Dashboard schon
  // gerendert war) — stattdessen prüfen, ob das Login-Formular (Passwortfeld)
  // noch da ist. Ist es weg, war der Login erfolgreich.
  if (await page.locator('input[type="password"]').count()) {
    const errText = await page.locator('body').innerText().catch(() => '');
    throw new Error('Login im Cygnologic Hub (Masterzugang) fehlgeschlagen: ' + errText.slice(0, 200));
  }
  // Nach dem Login stößt die App selbst noch eine eigene Weiterleitung aufs
  // Dashboard an ("/") — ohne diese abzuwarten, unterbricht ein direkt
  // anschließendes page.goto(...) diese laufende Navigation (live
  // beobachtet: "Navigation ... is interrupted by another navigation").
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1000);
  return page;
}

// Liest Schritt 0 ("Für welche Filiale soll die Reklamation angelegt
// werden?") und liefert {marktNr: kKunde} für ALLE Filialen — einmal pro
// Skript-Lauf aufrufen, nicht pro Filiale (spart 30 weitere Seitenaufrufe).
async function getFilialeKundenMap(hub) {
  await hub.goto(HUB_URL + '/complaints/new', { waitUntil: 'networkidle' });
  await hub.waitForTimeout(1000);
  const map = await hub.evaluate(() => {
    const out = {};
    document.querySelectorAll('button').forEach((btn) => {
      // querySelectorAll liefert Dokumentreihenfolge (Vorfahre vor Kind) —
      // nicht einfach spans[0] nehmen (das ist der umschließende Wrapper-
      // Span mit dem GESAMTEN Kartentext), sondern gezielt den Span suchen,
      // dessen GETRIMMTER Text exakt 6 Ziffern ist (die Kostenstelle).
      let marktNr = null;
      btn.querySelectorAll('span').forEach((sp) => {
        if (marktNr) return;
        const t = (sp.textContent || '').trim();
        if (/^\d{6}$/.test(t)) marktNr = t;
      });
      if (!marktNr) return;
      // kKunde ist die LETZTE Zahl im Kartentext (davor können weitere
      // Zahlen aus der Adresse stehen, z.B. Hausnummern).
      const nums = (btn.textContent || '').match(/\d+/g) || [];
      const kKunde = nums[nums.length - 1];
      if (kKunde && kKunde !== marktNr) out[marktNr] = kKunde;
    });
    return out;
  });
  if (!Object.keys(map).length) throw new Error('Filialen-Liste in Schritt 0 (/complaints/new) nicht gefunden — hat sich das Layout geändert?');
  return map;
}

// Öffnet Schritt 1 (Auftrag wählen) für eine Filiale — MUSS über Schritt 0
// geklickt werden (live bestätigt, 04.12.2026): ein direkter URL-Sprung zu
// step-1?kKunde=X zeigt zwar beim ersten Laden die richtige Auftragsliste,
// aber die App merkt sich die gewählte Filiale dann NICHT intern — klickt
// man von Schritt 2 (Artikel) aus "Zurück", springt die App auf Schritt 0
// ("Filiale wählen") statt zurück zu Schritt 1 derselben Filiale. Über
// Schritt 0 geklickt (wie ein echter Nutzer) bleibt "Zurück" dagegen
// durchgehend korrekt innerhalb der gewählten Filiale.
async function startNewReklamationForMarktNr(hub, marktNr) {
  await hub.goto(HUB_URL + '/complaints/new', { waitUntil: 'networkidle' });
  // Dieselbe Verzögerung wie bei Schritt 1 (siehe unten) tritt auch hier auf:
  // die Filialenliste wird per eigenem API-Call nachgeladen, networkidle
  // reicht dafür nicht. Auf das Suchfeld warten, das erst erscheint, wenn
  // Schritt 0 wirklich fertig gerendert ist (live beobachtet an Filiale
  // 402257: ohne diese Wartezeit fand die anschließende Kartensuche die
  // Filiale manchmal nicht, obwohl sie ganz normal gelistet ist).
  await hub.locator('input[type="search"]').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
  await hub.waitForTimeout(800);
  const card = hub.locator('button').filter({ has: hub.locator('span', { hasText: new RegExp('^' + marktNr + '$') }) }).first();
  if (!(await card.count())) throw new Error('Filiale ' + marktNr + ' nicht in /complaints/new Schritt 0 gefunden — hat sich das Layout geändert oder ist die Kostenstelle nicht mehr gelistet?');
  await card.click();
  // Schritt 1 (Auftragsliste) wird per SPA-Routenwechsel nachgeladen (eigener
  // API-Call, der live beobachtet ERST NACH dem Klick-Handler startet) — ein
  // fixer Timeout war bei Filialen mit größeren/mehr Aufträgen (z.B. 402205,
  // ein Auftrag mit 29 Artikeln) zu knapp, und networkidle schlug sogar noch
  // schlechter zu früh an (zum Prüfzeitpunkt lief noch gar kein Request,
  // "idle" also trivial erfüllt) — live bestätigt: der Auftragsliste-Inhalt
  // erschien dort erst ~1s NACHDEM networkidle schon zurückgekehrt war.
  // Stattdessen auf den echten Untertitel von Schritt 1 warten (live
  // bestätigt eindeutig + sichtbar, anders als "Auftrag wählen" selbst, das
  // mehrfach im DOM vorkommt — u.a. als VERSTECKTES Breadcrumb-Label, auf das
  // ein Locator sonst anspringt und nie sichtbar wird) — erscheint in
  // Schritt 1 immer, auch bei 0 Aufträgen. Großzügiges Timeout, da die
  // Ladezeit je Filiale variiert.
  await hub.locator('text=Wählen Sie den betroffenen Auftrag').first().waitFor({ state: 'visible', timeout: 20000 });
  await hub.waitForTimeout(500);
}

// Lädt die 31 Zugangsdaten {marktNr: {markt, login, password}}. Lokal aus
// der gitignoreten automation/secrets/kartoffel-kuhn-webshop.json (wie bei
// der einmaligen Extraktion aus der Zugangsdaten-Excel, Auftrag t.duong
// 03.12.2026); auf Cloud Run (kein lokales Dateisystem mit diesem Secret)
// stattdessen aus Secret Manager unter dem Namen
// KARTOFFEL_KUHN_WEBSHOP_CREDS (JSON-Blob, region-unabhängig — einmal pro
// GCP-Projekt, nicht pro Region, da alle 31 Filialen geteilt verwaltet
// werden). Muss vor dem ersten echten Deploy einmalig per
// `setSecret('KARTOFFEL_KUHN_WEBSHOP_CREDS', JSON.stringify(creds))`
// angelegt werden (gleiche Mechanik wie migrate-secrets.ps1 für die
// anderen Secrets).
async function loadAllCreds() {
  const fs = require('fs');
  const path = require('path');
  const localPath = path.join(__dirname, '..', 'secrets', 'kartoffel-kuhn-webshop.json');
  if (fs.existsSync(localPath)) return JSON.parse(fs.readFileSync(localPath, 'utf8'));
  const { getSecret } = require('./secrets-client');
  const raw = await getSecret('KARTOFFEL_KUHN_WEBSHOP_CREDS');
  if (!raw) throw new Error('Keine Kartoffel-Kuhn-Zugangsdaten gefunden (weder lokale Datei noch Secret Manager "KARTOFFEL_KUHN_WEBSHOP_CREDS").');
  return JSON.parse(raw);
}

async function login(page, cred) {
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  const cookieBtn = page.locator('button:has-text("Nur technisch notwendige")').first();
  if (await cookieBtn.count()) await cookieBtn.click().catch(() => {});
  await page.waitForTimeout(500);
  await page.fill('#loginMail', cred.login);
  await page.fill('#loginPassword', cred.password);
  await page.locator('form:has(#loginPassword) button[type="submit"]').first().click({ force: true });
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(2000);
  const errLines = (await page.locator('body').innerText().catch(() => '')).split('\n').filter((l) => /falsch|ungültig|invalid/i.test(l));
  if (errLines.length) throw new Error('Login bei Kartoffel-Kuhn-Webshop fehlgeschlagen: ' + errLines.join(' | '));

  // "Ihr Liefertermin"-Modal nach Login wegklicken, falls vorhanden.
  const verstandenBtn = page.locator('button:has-text("Verstanden")').first();
  if (await verstandenBtn.count()) {
    await verstandenBtn.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(500);
  }
}

// Öffnet den Cygnologic Hub über den SSO-Link. Der Hub öffnet sich in einem
// neuen Tab/Popup — wird einer erkannt, wird DAS als "hub"-Seite genutzt,
// sonst (Layout-Änderung?) die aktuelle Seite selbst.
async function openCygnologicHub(page) {
  const cygLink = page.locator('text=/Cygnologic/i').first();
  if (!(await cygLink.count())) throw new Error('"Cygnologic Hub"-Link nicht gefunden — ist der Webshop-Login fehlgeschlagen oder hat sich die Navigation geändert?');
  const [popup] = await Promise.all([
    page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null),
    cygLink.click(),
  ]);
  const hub = popup || page;
  await hub.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await hub.waitForTimeout(1500);
  return hub;
}

async function startNewReklamation(hub) {
  await hub.locator('text=Neue Reklamation').first().click();
  await hub.waitForTimeout(2500);
}

// Schritt 1 (Auftrag wählen) — liest die sichtbaren Auftrags-Karten, OHNE
// eine davon auszuwählen. Format pro Karte: "#<Nr>\nBestellt <Datum>\n...
// \n<N> Artikel" + ein Status-Badge-Text irgendwo dazwischen.
async function readAuftragCandidates(hub) {
  // Leaf-Knoten mit "#<Nr>" suchen (nicht irgendeinen Vorfahren, der
  // denselben Text enthält — sonst entstehen Duplikate derselben Karte),
  // dann von dort zur Karten-Wurzel hoch für Datum/Status/Artikelzahl.
  const texts = await hub.evaluate(() => {
    const out = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.children.length > 0) return;
      const t = (el.textContent || '').trim();
      if (!/^#\d+$/.test(t) || el.offsetParent === null) return;
      // Hochklettern, aber NUR solange der Vorfahre noch genau EINE
      // "#Nr"-Referenz enthält — sobald ein Schritt eine zweite einführt,
      // ist die Karten-Grenze überschritten (gemeinsamer Listen-Container),
      // einen Schritt zurück bleiben.
      let node = el;
      for (let i = 0; i < 6 && node.parentElement; i++) {
        const parent = node.parentElement;
        const count = (parent.textContent.match(/#\d+/g) || []).length;
        if (count > 1) break;
        node = parent;
      }
      out.push(node.innerText || t);
    });
    return out;
  });
  const seen = new Set();
  const out = [];
  for (const text of texts) {
    const auftragNr = (text.match(/#(\d+)/) || [])[1];
    if (!auftragNr || seen.has(auftragNr)) continue;
    seen.add(auftragNr);
    const datum = (text.match(/Bestellt (\d{2}\.\d{2}\.\d{4})/) || [])[1] || null;
    const artikelCount = (text.match(/(\d+)\s*Artikel/) || [])[1] || null;
    const status = (text.match(/(Offen|Verpackt|Versendet|Teilw\. versendet|Verzögert|Teilw\. zugestellt|Zugestellt)/) || [])[1] || null;
    out.push({ auftragNr, datum, status, artikelCount: artikelCount ? parseInt(artikelCount, 10) : null, raw: text.trim() });
  }
  return out;
}

async function selectAuftrag(hub, auftragNr) {
  const card = hub.locator('text=/^#' + auftragNr + '\\b/').first();
  if (!(await card.count())) throw new Error('Auftrag #' + auftragNr + ' nicht in der Liste gefunden.');
  await card.click();
  await hub.waitForTimeout(2000);
}

// Schritt 2 (Artikel wählen) — liest die Artikel-Karten des gewählten
// Auftrags, OHNE eine davon auszuwählen. Jede Karte ist ein <button>, Text
// z.B. "Diversey - Soft Care Spray, ...\nAF10110\n1 Stück bestellt".
async function readArtikelCandidates(hub) {
  const cards = await hub.locator('button').filter({ hasText: /AF[\w-]+/ }).all();
  const out = [];
  for (const card of cards) {
    const text = (await card.innerText()).trim();
    const code = (text.match(/\b(AF[\w-]+)\b/) || [])[1];
    // Gruppe 2 (Stück/Kisten/Karton) wird MIT gespeichert (einheit) - vorher
    // verworfen, dadurch wusste mitarbeiter.html nie, ob "max 7" 7 Stück
    // oder 7 Kisten/Karton bedeutet (Rückmeldung t.duong 17.12.2026).
    const qtyMatch = text.match(/(\d+)\s*(Stück|Kisten|Karton)\s*bestellt/);
    if (!code) continue;
    const name = text.split('\n')[0].replace(/\s*(📷|Foto)\s*$/, '').trim();
    out.push({ code, name, mengeBestellt: qtyMatch ? parseInt(qtyMatch[1], 10) : null, einheit: qtyMatch ? qtyMatch[2] : null, raw: text });
  }
  return out;
}

async function selectArtikel(hub, artikelCode) {
  const card = hub.locator('button').filter({ hasText: artikelCode }).first();
  if (!(await card.count())) throw new Error('Artikel ' + artikelCode + ' nicht in der Liste des gewählten Auftrags gefunden.');
  await card.click();
  await hub.waitForTimeout(1000);
}

// Setzt die Menge über den +/- Stepper der ZULETZT ausgewählten/sichtbaren
// Artikel-Detailkarte (live bestätigt: button[aria-label="mehr"/"weniger"]
// + eine .tabular-nums-Zahlenanzeige dazwischen). Lässt die Einheit
// (Stück/Kisten) unangetastet auf der Standard-Auswahl.
async function setMenge(hub, n) {
  // Nur die GERADE ausgeklappte Artikel-Detailkarte zeigt den Stepper
  // (andere ausgewählte Artikel sind zu dem Zeitpunkt eingeklappt) — daher
  // über aria-label statt über die "MENGE"-Überschrift (Playwrights
  // text=-Locator matched dort unzuverlässig einen zu großen Vorfahren),
  // und davon die LETZTE sichtbare, die zum zuletzt angeklickten Artikel
  // gehört.
  const minusBtn = hub.locator('button[aria-label="weniger"]:visible').last();
  const plusBtn = hub.locator('button[aria-label="mehr"]:visible').last();
  if (!(await plusBtn.count())) throw new Error('Mengen-Stepper nicht gefunden — wurde vorher ein Artikel ausgewählt?');
  const valueEl = plusBtn.locator('xpath=preceding-sibling::div[1]//*[contains(@class,"tabular-nums")]');
  // Jeder Klick bewegt den Stepper genau 1 Schritt in Richtung n (current
  // wird jede Runde frisch gelesen, kein Überschießen möglich) - die nötige
  // Klickzahl ist also höchstens n selbst (vom Startwert 0/1 aus). Live
  // beobachtet (402286, 17.12.2026): bei großen Mengen wie 64 oder 180 riss
  // das feste Limit von 50 den Vorgang vorzeitig ab, obwohl der Stepper
  // einwandfrei reagierte - +20 Puffer für Verzögerungen, min. 60 wie vorher.
  const maxGuard = Math.max(n + 20, 60);
  for (let guard = 0; guard < maxGuard; guard++) {
    const current = parseInt((await valueEl.textContent() || '0').trim(), 10) || 0;
    if (current === n) return;
    await (current < n ? plusBtn : minusBtn).click();
    await hub.waitForTimeout(150);
  }
  throw new Error('Menge konnte nicht auf ' + n + ' gesetzt werden nach ' + maxGuard + ' Versuchen (Stepper reagiert nicht wie erwartet).');
}

async function selectGrund(hub, grundLabel) {
  const btn = hub.locator('text=REKLAMATIONSGRUND').first().locator('xpath=..').getByText(grundLabel, { exact: true }).first();
  if (!(await btn.count())) throw new Error('Reklamationsgrund "' + grundLabel + '" nicht gefunden — gültige Werte: Qualitätsmangel, Falsche Menge, Falscher Artikel.');
  await btn.click();
  await hub.waitForTimeout(500);
}

// Zurück von Schritt 2 (Artikel wählen) zu Schritt 1 (Auftrag wählen) —
// genutzt von sync-cygnologic-orders.js, um nacheinander mehrere Aufträge
// desselben Wizard-Durchlaufs auszulesen, ohne jedes Mal neu einzuloggen.
async function goBackToAuftragWahl(hub) {
  await hub.locator('button:has-text("Zurück")').first().click();
  await hub.waitForTimeout(1500);
}

// Schritt 2 -> Schritt 3.
async function goToFotos(hub) {
  await hub.locator('button:has-text("Weiter")').first().click({ timeout: 10000 });
  await hub.waitForTimeout(2000);
}

// Schritt 3 ist PRO ARTIKEL (bei mehreren Artikeln: "Artikel X von N",
// nacheinander). Lädt für den GERADE sichtbaren Artikel Produktfoto (immer
// versucht) und Etikettfoto (nur falls diese Sektion auf der Seite
// tatsächlich existiert — manche Artikel, z.B. lose Ware, haben keine) hoch,
// dann klickt "Weiter" (nächster Artikel) oder "Zur Zusammenfassung"
// (letzter Artikel). Gibt true zurück, wenn danach Schritt 4 erreicht ist.
async function uploadFotosForCurrentArticleAndContinue(hub, { produktFotoDataUrl, etikettFotoDataUrl }) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const writeTmp = (dataUrl, tag) => {
    const m = /^data:(image\/\w+);base64,(.+)$/.exec(dataUrl || '');
    if (!m) return null;
    const ext = m[1].split('/')[1] || 'jpg';
    const p = path.join(os.tmpdir(), `cygnologic-${tag}-${Date.now()}.${ext}`);
    fs.writeFileSync(p, Buffer.from(m[2], 'base64'));
    return p;
  };

  const produktHeading = hub.locator('text=Produktfoto').first();
  if (await produktHeading.count()) {
    const input = produktHeading.locator('xpath=following::input[@type="file"][1]');
    const p = writeTmp(produktFotoDataUrl, 'produkt');
    if (p) { await input.setInputFiles(p); fs.unlinkSync(p); await hub.waitForTimeout(800); }
  }
  const etikettHeading = hub.locator('text=Etikettfoto').first();
  if (await etikettHeading.count()) {
    if (etikettFotoDataUrl) {
      const input = etikettHeading.locator('xpath=following::input[@type="file"][1]');
      const p = writeTmp(etikettFotoDataUrl, 'etikett');
      if (p) { await input.setInputFiles(p); fs.unlinkSync(p); await hub.waitForTimeout(800); }
    }
  }

  const zurZusammenfassung = hub.locator('button:has-text("Zur Zusammenfassung")').first();
  const weiter = hub.locator('button:has-text("Weiter")').first();
  if (await zurZusammenfassung.count() && await zurZusammenfassung.isEnabled().catch(() => false)) {
    await zurZusammenfassung.click();
    await hub.waitForTimeout(2000);
    return true;
  }
  if (await weiter.count() && await weiter.isEnabled().catch(() => false)) {
    await weiter.click();
    await hub.waitForTimeout(2000);
    return false;
  }
  throw new Error('Weder "Zur Zusammenfassung" noch "Weiter" ist nach dem Foto-Upload aktiv — fehlt ein Pflichtfoto?');
}

// Liest den Namen/Code des Artikels, der GERADE in Schritt 3 angezeigt wird
// (um reportedItems richtig zuzuordnen, falls die Wizard-Reihenfolge nicht
// der Auswahl-Reihenfolge entspricht).
async function currentFotoStepArtikel(hub) {
  const text = await hub.locator('main, body').first().innerText().catch(() => '');
  const code = (text.match(/\b(AF[\w-]+)\b/) || [])[1] || null;
  return { code };
}

async function setNotiz(hub, text) {
  if (!text) return;
  const area = hub.locator('textarea[placeholder*="Weitere Hinweise"], textarea[placeholder*="Hinweise"]').first();
  if (await area.count()) await area.fill(text);
}

// Die EINZIGE Stelle, die wirklich eine Reklamation erstellt. Wird nur von
// sync-cygnologic-submit.js aufgerufen, und dort nur nach bestätigter
// confirmedSelection + außerhalb von CYGNOLOGIC_DRY_RUN.
async function submitReklamation(hub) {
  await hub.locator('button:has-text("Reklamation einreichen")').first().click();
  await hub.waitForTimeout(3000);
}

module.exports = {
  loadAllCreds,
  login, openCygnologicHub, startNewReklamation,
  loadMasterCreds, loginMaster, getFilialeKundenMap, startNewReklamationForMarktNr,
  readAuftragCandidates, selectAuftrag, goBackToAuftragWahl,
  readArtikelCandidates, selectArtikel, setMenge, selectGrund,
  goToFotos, uploadFotosForCurrentArticleAndContinue, currentFotoStepArtikel,
  setNotiz, submitReklamation,
};
