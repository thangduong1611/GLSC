// Gemeinsamer Gemini-API-Aufruf für sync-cygnologic-lookup.js (Text-
// Übersetzung) und claude-vision.js (Foto-Erkennung) — beide riefen vorher
// einzeln fetch() auf, jetzt zentral mit Retry bei vorübergehender
// Überlastung (HTTP 503 "This model is currently experiencing high demand"
// — live beim Testen mehrfach beobachtet, ca. jeder 2. Aufruf). Ohne Retry
// würde das bei schlechtem Timing still auf den unübersetzten Text bzw.
// "kein Lieferschein erkannt" zurückfallen, ohne dass das auffällt.
async function callGemini(model, apiKey, body, { retries = 3, delayMs = 3000 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    const errText = await res.text();
    lastErr = new Error(`Gemini API Fehler ${res.status}: ${errText}`);
    if (res.status !== 503 || attempt === retries) throw lastErr;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw lastErr;
}

function extractText(data) {
  const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  return parts ? parts.map((p) => p.text || '').join('') : '';
}

module.exports = { callGemini, extractText };
