// Vercel Serverless Function (ES Module)
// Hinweis: Lege im Projekt-Root eine package.json mit { "type": "module" } an.

const ALLOWED_MODELS = ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-4-hydrogen'];
const DEFAULT_MODEL = 'gemini-3.8-flash';
const ALLOWED_MIME = ['application/pdf', 'image/png', 'image/jpeg'];
// Vercel erlaubt ca. 4,5 MB Request-Body; Base64 ist ~33 % größer als die Originaldatei.
const MAX_BASE64_LENGTH = 4.2 * 1024 * 1024;

export const maxDuration = 60;

export const config = {
  maxDuration: 60,
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Methode nicht erlaubt. Bitte POST verwenden.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Serverfehler: GEMINI_API_KEY ist in Vercel nicht gesetzt.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Ungültiger Request-Body (kein gültiges JSON).' });
    }
  }

  const { fileBase64, mimeType, systemPrompt, model } = body || {};
  const selectedModel = model || DEFAULT_MODEL;

  if (!ALLOWED_MODELS.includes(selectedModel)) {
    return res.status(400).json({ error: 'Unbekanntes Modell. Erlaubt: ' + ALLOWED_MODELS.join(', ') + '.' });
  }
  if (!fileBase64 || typeof fileBase64 !== 'string') {
    return res.status(400).json({ error: 'Es wurde keine Datei übermittelt.' });
  }
  if (!ALLOWED_MIME.includes(mimeType)) {
    return res.status(400).json({ error: 'Dateityp nicht unterstützt. Erlaubt sind PDF, PNG und JPG.' });
  }
  if (fileBase64.length > MAX_BASE64_LENGTH) {
    return res.status(413).json({ error: 'Die Datei ist zu groß. Bitte lade eine Datei mit maximal ca. 3 MB hoch.' });
  }
  if (!systemPrompt || typeof systemPrompt !== 'string' || !systemPrompt.trim()) {
    return res.status(400).json({ error: 'Der System-Prompt ist leer.' });
  }

  const payload = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType, data: fileBase64 } },
          { text: 'Analysiere das hochgeladene Dokument gemäß deinen Anweisungen.' },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: 'low' },
    },
  };

  try {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${selectedModel}:generateContent`;
    const response = await fetch(geminiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const apiMessage = data?.error?.message || `HTTP ${response.status}`;
      const status = response.status === 429 ? 429 : 502;
      return res.status(status).json({ error: `Gemini-API-Fehler: ${apiMessage}` });
    }

    if (data?.promptFeedback?.blockReason) {
      return res.status(422).json({ error: `Anfrage wurde von Gemini blockiert (${data.promptFeedback.blockReason}).` });
    }

    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';

    if (!text) {
      const reason = data?.candidates?.[0]?.finishReason;
      return res.status(502).json({
        error: `Gemini hat keine Antwort geliefert${reason ? ` (Grund: ${reason})` : ''}. Bitte versuche es erneut.`,
      });
    }

    return res.status(200).json({ result: text });
  } catch (err) {
    return res.status(500).json({ error: `Netzwerk- oder Serverfehler: ${err.message}` });
  }
}
