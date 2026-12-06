// Liest ein Foto aus einer Wareneingang-Schnellmeldung (nur Foto + Freitext-
// Notiz, kein Lieferant/Auftrag-Feld) und prüft per Claude-Vision, ob es sich
// um einen Schwan-Asia-Food-Lieferschein handelt — falls ja, werden HK-Nummer
// und Kunden-Nr extrahiert, damit sync-schwan-lookup.js denselben Kunde→
// Auftrag→Artikel-Ablauf wie bei den vollständig ausgefüllten Meldungen
// fahren kann (Auftrag t.duong 11.09.2026: "Sử dụng AI để chọn đúng đơn
// hàng trong báo cáo nhanh").
//
// BEWUSST KONSERVATIV: liefert das Modell istSchwanLieferschein:false oder
// gar keine gültige Antwort, wird die Meldung komplett übersprungen (kein
// Vorschlag, kein Rätselraten) — der Admin behandelt sie wie bisher von Hand.
require('dotenv').config();
const { callGemini, extractText } = require('./gemini-client');

// Seit 06.12.2026 (Auftrag t.duong): Gemini API statt Anthropic API — siehe
// sync-cygnologic-lookup.js für die Begründung (kostenlose Nutzung bei dieser
// geringen Häufigkeit). Fachlich identisch, nur Foto-Encoding/Response-Form
// an Gemini angepasst (inline_data/candidates statt image-source/content).
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-3.8-flash';

const PROMPT = `Dies ist ein Foto, das ein Mitarbeiter bei einer Wareneingang-Reklamation hochgeladen hat.

Prüfe: ist das ein LIEFERSCHEIN von "Schwan Asia Food" (erkennbar am Logo/Schriftzug "Schwan Asia Food" oben auf dem Beleg, mit Feldern wie "HK-XXXXXX", "Kunden-Nr: SCXXXX", "Lieferdatum")?

Antworte AUSSCHLIESSLICH mit einem JSON-Objekt, keine Erklärung, kein Markdown:
- Falls JA, ein Schwan-Lieferschein: {"istSchwanLieferschein": true, "hkNummer": "HK-XXXXXX" (exakt wie gedruckt, oder null falls nicht lesbar), "kundenNr": "SCXXXX" (oder null), "kostenstelle": "XXXXXX" (6-stellige Zahl vor dem Marktnamen, oder null), "lieferdatum": "YYYY-MM-DD" (oder null)}
- Falls NEIN (z.B. Foto von Ware, Verpackung, irgendetwas anderes): {"istSchwanLieferschein": false}

Bei Unsicherheit: istSchwanLieferschein: false.`;

async function extractLieferschein(dataUrl) {
  if (!API_KEY) throw new Error('GEMINI_API_KEY fehlt in .env');
  const m = /^data:(image\/\w+);base64,(.+)$/.exec(dataUrl || '');
  if (!m) return { istSchwanLieferschein: false };
  const [, mediaType, base64] = m;

  const data = await callGemini(MODEL, API_KEY, {
    contents: [{
      parts: [
        { inline_data: { mime_type: mediaType, data: base64 } },
        { text: PROMPT },
      ],
    }],
  });
  const text = extractText(data);
  if (!text) return { istSchwanLieferschein: false };
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return { istSchwanLieferschein: false };
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    return parsed && typeof parsed === 'object' ? parsed : { istSchwanLieferschein: false };
  } catch (e) {
    return { istSchwanLieferschein: false };
  }
}

module.exports = { extractLieferschein };
