// Ersetzt die bisherige "anonym + Personalnummer" Anmeldung von mitarbeiter.html
// durch eine echte Identitätsbindung: der Mitarbeiter meldet sich mit PID + PIN
// an, hier geprüft, und bekommt ein Firebase Custom Token mit uid `emp_<pid>`
// und Claim `pid` zurück. Vorher konnte JEDER anonyme Nutzer sich als jede
// beliebige Personalnummer ausgeben (Firestore-Regeln konnten das nicht
// unterscheiden — anonyme Auth hat keine Identität, nur "irgendwer ist
// angemeldet"). Jetzt kann firestore.rules `request.auth.token.pid` prüfen.
//
// Läuft mit Admin SDK (bypasst Firestore-Regeln bewusst, wie jede
// Cloud-Run-Route hier) — die eigentliche Prüfung passiert in diesem Skript.
// Erste Anmeldung eines Mitarbeiters legt den PIN fest (Self-Service, kein
// Admin muss PINs verteilen) — jede weitere Anmeldung muss ihn bestätigen.
//
// WO DER PIN-HASH LIEGT (Änderung 20.09.2026): emps/{pid} ist für JEDE
// angemeldete Mitarbeiter-Sitzung lesbar (firestore.rules) — dort liegende
// bcrypt-Hashes von nur 4-6-stelligen PINs wären offline in Minuten zu knacken.
// Der Hash liegt deshalb in emp_pins/{pid} (nur Admin SDK, für Clients komplett
// gesperrt). In emps/{pid}.pinHash steht nur noch der Marker PIN_MARKER = "es
// gibt einen PIN". Bewusst unter dem alten Feldnamen: das "PIN zurücksetzen"
// in index.html löscht genau dieses Feld — so wirkt auch eine noch nicht
// aktualisierte, alte index.html weiter (Marker weg = kein PIN, ein veralteter
// Hash in emp_pins wird beim nächsten Festlegen überschrieben und nie benutzt).
// Fehlversuchs-Zähler und Sperre bleiben in emps (keine Geheimnisse, und die
// Sperr-Liste in index.html liest sie dort live).
const bcrypt = require('bcryptjs');
const { getDb, admin } = require('./firestore-client');

const PIN_MARKER = '@emp_pins';
const PIN_REGEX = /^\d{4,6}$/;
// Sperr-Regeln (Änderung 20.09.2026, nach vielen Meldungen "Zu viele
// Fehlversuche"): früher 5 Versuche → immer 15 Min. Sperre — für Mitarbeiter,
// die ihren selbst gewählten PIN nach ein paar Tagen vergessen hatten, zu hart
// und ohne jede Vorwarnung. Jetzt 8 Versuche und eine STUFENWEISE steigende
// Sperre (5 → 15 → 30 Min.), die erst bei erfolgreichem Login wieder auf die
// erste Stufe zurückfällt: wer sich nur vertippt hat, wartet kurz; wer den PIN
// dauerhaft rät (Brute-Force), wird trotzdem auf ~16 Versuche/Stunde gebremst
// (früher 20/Stunde — also nicht schwächer als vorher).
const MAX_VERSUCHE = 8;
const SPERR_STUFEN_MIN = [5, 15, 30];

// Liefert den gespeicherten Hash oder null, wenn (noch) kein PIN gesetzt ist.
// Jeder andere Zustand — Marker gesetzt, aber emp_pins leer, oder ein echter
// Hash direkt in emps — ist kaputt und darf NICHT als "kein PIN" durchgehen
// (jeder, der die Personalnummer kennt, könnte sonst einen eigenen PIN
// festlegen): hart abbrechen, der Gebietsleiter setzt den PIN dann per Reset
// zurück. (Der Altbestand mit Hash in emps wurde am 20.09.2026 per
// migrate-pin-hashes.js vollständig umgezogen.)
async function readPinHash(db, pid, d) {
  if (!d.pinHash) return null;
  const invalid = () => { const e = new Error('pin_state_invalid'); e.status = 500; return e; };
  if (d.pinHash !== PIN_MARKER) throw invalid();
  const p = await db.collection('emp_pins').doc(pid).get();
  const hash = p.exists ? (p.data() || {}).pinHash : null;
  if (!hash) throw invalid();
  return { hash };
}

// opts.v >= 2: neuer Client (mitarbeiter.html vom 20.09.2026) — beim ersten
// Login MUSS der PIN zweimal eingegeben werden (opts.pinConfirm), damit ein
// Tippfehler nicht unbemerkt der "gültige" PIN wird. Alte, noch geöffnete
// Clients senden kein v und behalten das bisherige Verhalten (PIN sofort
// übernehmen), damit beim Ausrollen niemand plötzlich einen Fehler sieht.
async function employeeLogin(pid, pin, opts) {
  opts = opts || {};
  if (!pid || typeof pid !== 'string') { const e = new Error('not_found'); e.status = 404; throw e; }
  if (!pin || !PIN_REGEX.test(pin)) { const e = new Error('pin_format'); e.status = 400; throw e; }

  const db = getDb();
  const ref = db.collection('emps').doc(pid);
  const doc = await ref.get();
  if (!doc.exists) { const e = new Error('not_found'); e.status = 404; throw e; }
  const d = doc.data() || {};
  if (d.active === false) { const e = new Error('inactive'); e.status = 403; throw e; }

  const now = Date.now();
  const lockedUntilMs = d.pinLockedUntil && d.pinLockedUntil.toMillis ? d.pinLockedUntil.toMillis() : 0;
  if (lockedUntilMs > now) {
    const e = new Error('locked'); e.status = 429;
    e.retryAfterMin = Math.max(1, Math.ceil((lockedUntilMs - now) / 60000));
    throw e;
  }

  const stored = await readPinHash(db, pid, d);
  let isNewPin = false;
  if (!stored) {
    // Erste Anmeldung überhaupt (oder Admin hat den PIN zurückgesetzt) — der
    // gerade eingegebene PIN wird als der neue, gültige PIN übernommen.
    if (opts.v >= 2) {
      if (typeof opts.pinConfirm !== 'string') { const e = new Error('pin_setup_required'); e.status = 409; throw e; }
      if (opts.pinConfirm !== pin) { const e = new Error('pin_mismatch'); e.status = 400; throw e; }
    }
    isNewPin = true;
    const hash = await bcrypt.hash(pin, 10);
    // Reihenfolge wichtig: erst den Hash ablegen, dann den Marker setzen — so
    // zeigt der Marker nie auf einen (noch) fehlenden Hash.
    await db.collection('emp_pins').doc(pid).set({
      pinHash: hash, pinSetAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await ref.update({
      pinHash: PIN_MARKER, pinSetAt: admin.firestore.FieldValue.delete(),
      pinFailCount: 0, pinLockedUntil: admin.firestore.FieldValue.delete(),
      pinLockCount: admin.firestore.FieldValue.delete(),
    });
  } else {
    const ok = await bcrypt.compare(pin, stored.hash);
    if (!ok) {
      const failCount = (d.pinFailCount || 0) + 1;
      if (failCount >= MAX_VERSUCHE) {
        const stufe = d.pinLockCount || 0;
        const minuten = SPERR_STUFEN_MIN[Math.min(stufe, SPERR_STUFEN_MIN.length - 1)];
        await ref.update({
          pinFailCount: 0, pinLockCount: stufe + 1,
          pinLockedUntil: admin.firestore.Timestamp.fromMillis(now + minuten * 60 * 1000),
        });
        // Direkt "gesperrt" melden (statt einem letzten "falsch"), damit der
        // Mitarbeiter sofort die richtige Wartezeit sieht.
        const e = new Error('locked'); e.status = 429; e.retryAfterMin = minuten; throw e;
      }
      await ref.update({ pinFailCount: failCount });
      const e = new Error('wrong_pin'); e.status = 401;
      e.attemptsLeft = MAX_VERSUCHE - failCount;
      throw e;
    }
    if (d.pinFailCount || d.pinLockCount || d.pinLockedUntil) {
      await ref.update({
        pinFailCount: 0,
        pinLockCount: admin.firestore.FieldValue.delete(),
        pinLockedUntil: admin.firestore.FieldValue.delete(),
      });
    }
  }

  const token = await admin.auth().createCustomToken('emp_' + pid, { pid: pid });

  // Login-Protokoll für den "Nghi ngờ gian lận"-Hinweis in index.html (z.B.
  // neues Gerät kurz nach dem Logout einer Kollegin/eines Kollegen) — hier
  // serverseitig geschrieben, direkt nach der echten PIN-Prüfung, damit
  // Zeitpunkt UND Tatsache "Login war erfolgreich" nicht vom Client
  // manipulierbar sind (anders als der Logout-Eintrag, der aus
  // mitarbeiter.html kommt, siehe dort).
  await db.collection('login_events').add({
    empId: pid, empName: d.name || '', region: d.region || '',
    type: 'login', at: admin.firestore.FieldValue.serverTimestamp(),
    userAgent: typeof opts.userAgent === 'string' ? opts.userAgent.slice(0, 300) : '',
  }).catch((e) => { console.warn('[employee-login] login_events-Eintrag fehlgeschlagen:', e.message); });

  return { token, isNewPin };
}

module.exports = { employeeLogin, MAX_VERSUCHE, SPERR_STUFEN_MIN, PIN_MARKER };
