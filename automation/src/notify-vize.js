// Push-Benachrichtigung an alle Vize (Stellvertretung Gebietsleitung) einer
// Region, wenn in einer ihrer Filialen jemand krank wird oder (genehmigten)
// Urlaub bekommt - damit der Vize sofort weiß, wo evtl. ausgeholfen werden
// muss, ohne erst im Dienstplan nachzuschauen (Auftrag t.duong 01.10.2026).
// Nutzt die bereits vorhandene FCM-Token-Registrierung (mitarbeiter.html,
// maPushRegister -> emps/{id}.fcmTokens) - diese Datei ist die bisher
// fehlende SENDE-Seite dazu.
//
// type 'theke_ok' (Auftrag t.duong 29.12.2026): sofortige Meldung an Vize
// UND Gebietsleiter der Region, sobald ein Mitarbeiter sein Theke-Foto
// hochgeladen hat (mitarbeiter.html tkSend() -> maNotifyVize('theke_ok',
// sess)) - bewusst nur VOR 8 Uhr (Berlin) gesendet, siehe check-missing-
// theke.js für die "danach fehlt noch"-Gegenstück-Meldung um 8 Uhr. 'krank'
// und 'urlaub' bleiben unverändert (nur Vize, fest Deutsch) - type
// 'theke_ok' ist der einzige Zweig mit mehrsprachigem Versand.
const { getDb, admin } = require('./firestore-client');
const { collectTokenOwnersForRegion, sendGroupedByLang } = require('./theke-notify-targets');
const { tr } = require('./notify-i18n');

function isBeforeBerlin8am() {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false }).format(new Date()));
  return hour < 8;
}

async function notifyThekeOk({ region, filiale }) {
  if (!region || !filiale) throw new Error('region/filiale fehlen');
  if (!isBeforeBerlin8am()) return { sent: 0, failed: 0, reason: 'nach 8 Uhr - keine "da"-Meldung mehr nötig' };
  const db = getDb();
  const owners = await collectTokenOwnersForRegion(db, region);
  if (!owners.length) return { sent: 0, failed: 0, reason: 'niemand mit registriertem Push-Token in dieser Region' };
  const filialeName = filiale.replace(/^\d{6}:\s*/, '');
  // data-Payload wie bei check-missing-theke.js (Auftrag t.duong 29.12.2026) -
  // Klick öffnet/fokussiert die passende Seite direkt im Theke-Kalender.
  return sendGroupedByLang(db, owners, (lang, role) => ({
    title: tr(lang, 'theke_ok_title'),
    body: tr(lang, 'theke_ok_body', { filiale: filialeName }),
    data: {
      view: 'theke-check',
      targetPage: role === 'manager' ? 'index.html' : 'mitarbeiter.html',
      region,
      filiale,
    },
  }));
}

async function notifyVize({ region, filiale, name, type }) {
  if (type === 'theke_ok') return notifyThekeOk({ region, filiale });
  if (!region || !filiale || !name || !['krank', 'urlaub'].includes(type)) {
    throw new Error('region/filiale/name/type fehlen oder type ungültig');
  }
  const db = getDb();
  const snap = await db.collection('emps').where('region', '==', region).where('vize', '==', true).get();
  const tokens = [];
  snap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.active === false) return;
    (d.fcmTokens || []).forEach((t) => tokens.push(t));
  });
  if (!tokens.length) return { sent: 0, failed: 0, reason: 'keine Vize mit registriertem Push-Token in dieser Region' };

  const title = type === 'krank' ? '🤒 Krankmeldung' : '🌴 Urlaub genehmigt';
  const body = `${name} - ${filiale}`;
  const resp = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
  });

  // Tokens, die der Browser/das Gerät gelöscht hat (z.B. App deinstalliert),
  // wieder aus den Profilen entfernen - sonst wächst die Liste nur und jeder
  // Versuch schlägt für diese Tokens erneut fehl.
  const invalid = [];
  resp.responses.forEach((r, i) => {
    if (!r.success && r.error && (r.error.code === 'messaging/registration-token-not-registered')) invalid.push(tokens[i]);
  });
  if (invalid.length) {
    const batch = db.batch();
    snap.forEach((doc) => {
      const d = doc.data() || {};
      const own = (d.fcmTokens || []).filter((t) => invalid.includes(t));
      if (own.length) batch.update(doc.ref, { fcmTokens: admin.firestore.FieldValue.arrayRemove(...own) });
    });
    await batch.commit().catch(() => {});
  }

  return { sent: resp.successCount, failed: resp.failureCount };
}

module.exports = { notifyVize };
