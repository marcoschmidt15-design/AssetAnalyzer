// Vercel Serverless Function (ES Module): Depotdokument -> strukturierte Depotpositionen (Gemini).
// Benötigt in package.json: { "type": "module" } und die Umgebungsvariable GEMINI_API_KEY.

const HOLDINGS_MODEL = 'gemini-3.8-flash';
const ALLOWED_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];
const MAX_FILES = 5;
const MAX_BASE64_LENGTH = 4.2 * 1024 * 1024;
const ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

const HOLDINGS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    currency: { type: 'STRING', nullable: true },
    holdings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          isin: { type: 'STRING', nullable: true },
          quantity: { type: 'NUMBER', nullable: true },
          pricePerUnit: { type: 'NUMBER', nullable: true },
          value: { type: 'NUMBER', nullable: true },
        },
        required: ['name'],
      },
    },
  },
  required: ['holdings'],
};

const EXTRACTION_PROMPT = [
  'Extrahiere alle Wertpapierpositionen aus dem beigefügten Depotdokument.',
  'Pro Position: Unternehmen oder Fondsname (name), ISIN (isin, 12 Zeichen, sonst null),',
  'Stück bzw. Anzahl (quantity), Kurs pro Stück (pricePerUnit) und Kurswert (value).',
  'Zahlen ohne Tausendertrennzeichen, Dezimalpunkt statt Komma. Fehlt ein Wert, null setzen.',
  'Auch die Cashposition (Verrechnungskonto, Guthaben, Bargeld) als eigene Zeile: name "Cashposition", isin null, quantity null, pricePerUnit null, value = Betrag.',
  'Erfinde keine Positionen. Währung (currency) als ISO-Code, z. B. EUR.',
].join(' ');

/** Übernimmt nur geprüfte Felder aus der Gemini-Antwort. */
function sanitizeHoldings(list) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return (Array.isArray(list) ? list : [])
    .filter((h) => h && typeof h.name === 'string' && h.name.trim())
    .slice(0, 200)
    .map((h) => ({
      name: h.name.trim().slice(0, 120),
      isin: typeof h.isin === 'string' && ISIN_PATTERN.test(h.isin.trim().toUpperCase()) ? h.isin.trim().toUpperCase() : null,
      quantity: num(h.quantity),
      pricePerUnit: num(h.pricePerUnit),
      value: num(h.value),
    }));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Nur POST ist erlaubt.' });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Der Server ist nicht konfiguriert (GEMINI_API_KEY fehlt).' });
  }

  // items: je Datei entweder { text } (lesbares PDF) oder { fileBase64, mimeType } (Foto, Scan)
  const { items: rawItems, files: legacyFiles } = req.body || {};
  const items = Array.isArray(rawItems) ? rawItems : Array.isArray(legacyFiles) ? legacyFiles : null;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Es wurde keine Datei übermittelt.' });
  }
  if (items.length > MAX_FILES) {
    return res.status(400).json({ error: `Zu viele Dateien (maximal ${MAX_FILES}).` });
  }
  let totalLength = 0;
  for (const item of items) {
    if (item && typeof item.text === 'string' && item.text.trim()) {
      totalLength += item.text.length;
      continue;
    }
    if (!item || typeof item.fileBase64 !== 'string' || !item.fileBase64) {
      return res.status(400).json({ error: 'Eine der Dateien ist leer oder ungültig.' });
    }
    if (!ALLOWED_MIME_TYPES.includes(item.mimeType)) {
      return res.status(400).json({ error: 'Dateityp nicht unterstützt. Erlaubt sind PDF, PNG und JPG.' });
    }
    totalLength += item.fileBase64.length;
  }
  if (totalLength > MAX_BASE64_LENGTH) {
    return res.status(413).json({ error: 'Die Dateien sind zusammen zu groß (maximal ca. 4 MB).' });
  }

  const geminiRequestBody = {
    contents: [
      {
        role: 'user',
        parts: [
          ...items.map((item) => (typeof item.text === 'string'
            ? { text: 'Textinhalt des Depotdokuments:\n' + item.text }
            : { inlineData: { mimeType: item.mimeType, data: item.fileBase64 } })),
          { text: EXTRACTION_PROMPT },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      thinkingConfig: { thinkingLevel: 'low' },
      responseMimeType: 'application/json',
      responseSchema: HOLDINGS_SCHEMA,
    },
  };

  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${HOLDINGS_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(geminiRequestBody),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const apiMessage = data?.error?.message || `HTTP ${response.status}`;
      return res.status(response.status === 429 ? 429 : 502).json({ error: `Gemini-API-Fehler: ${apiMessage}` });
    }
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) {
      return res.status(502).json({ error: 'Gemini hat keine Depotdaten geliefert. Bitte versuche es erneut.' });
    }
    const parsed = JSON.parse(text);
    return res.status(200).json({
      holdings: sanitizeHoldings(parsed.holdings),
      currency: typeof parsed.currency === 'string' ? parsed.currency.trim().slice(0, 5).toUpperCase() : null,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Die Depotdaten konnten nicht gelesen werden: ' + (err.message || 'unbekannter Fehler') });
  }
}
