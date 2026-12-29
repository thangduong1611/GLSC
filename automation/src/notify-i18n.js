// Übersetzungen für Theke-Check-Push-Benachrichtigungen (notify-vize.js,
// check-missing-theke.js) - jeder Empfänger (Vize in emps, Gebietsleiter in
// managers) bekommt die Meldung in seiner eigenen gespeicherten Sprache
// (emps.lang/managers.lang, siehe maPushRegister()/ixPushRegister() -
// Auftrag t.duong 29.12.2026). emps kann alle 5 App-Sprachen haben,
// managers nur de/vi (index.html hat aktuell nur diese zwei) - die anderen
// drei bleiben trotzdem hier, falls das irgendwann erweitert wird.
const T = {
  de: {
    theke_ok_title: '🟢 Theke-Check',
    theke_ok_body: '{filiale} hat ein Theke-Foto hochgeladen - bitte kurz prüfen.',
    theke_missing_title: '🔴 Achtung',
    theke_missing_body: 'Es ist 8 Uhr und noch kein Theke-Foto da: {list}',
  },
  vi: {
    theke_ok_title: '🟢 Theke-Check',
    theke_ok_body: 'Tiệm {filiale} đã có ảnh Theke, check ngay.',
    theke_missing_title: '🔴 Cảnh báo',
    theke_missing_body: '8h rồi mà vẫn chưa có ảnh Theke: {list}',
  },
  en: {
    theke_ok_title: '🟢 Counter check',
    theke_ok_body: '{filiale} has uploaded a counter photo - check it now.',
    theke_missing_title: '🔴 Warning',
    theke_missing_body: "It's 8am and still no counter photo: {list}",
  },
  th: {
    theke_ok_title: '🟢 ตรวจเคาน์เตอร์',
    theke_ok_body: '{filiale} ส่งภาพเคาน์เตอร์แล้ว กรุณาตรวจสอบ',
    theke_missing_title: '🔴 คำเตือน',
    theke_missing_body: '8 โมงเช้าแล้วยังไม่มีภาพเคาน์เตอร์: {list}',
  },
  zh: {
    theke_ok_title: '🟢 柜台检查',
    theke_ok_body: '{filiale} 已上传柜台照片,请立即查看。',
    theke_missing_title: '🔴 警告',
    theke_missing_body: '已经8点了还没有柜台照片:{list}',
  },
};

function tr(lang, key, params) {
  const dict = T[lang] || T.de;
  let s = dict[key] || T.de[key] || key;
  if (params) Object.keys(params).forEach((p) => { s = s.split('{' + p + '}').join(params[p]); });
  return s;
}

module.exports = { tr };
