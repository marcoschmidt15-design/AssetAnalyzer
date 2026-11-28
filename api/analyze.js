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

const FUND_FIELDS = [
  'isin', 'symbol', 'name', 'quoteType', 'currency', 'currentPrice', 'trailingPE', 'forwardPE',
  'dividendYield', 'trailingAnnualDividendRate', 'marketCap', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow',
  'targetMeanPrice', 'recommendationKey',
];

// Übernimmt nur bekannte Felder mit einfachen Typen (keine freien Texte ins Prompt schleusen)
function sanitizeFundamentals(input) {
  if (!input || !Array.isArray(input.data)) return null;
  const items = input.data
    .filter((d) => d && d.status === 'ok')
    .slice(0, 80)
    .map((d) => {
      const out = {};
      for (const key of FUND_FIELDS) {
        const v = d[key];
        out[key] = typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' ? v.slice(0, 80) : null;
      }
      return out;
    });
  if (items.length === 0) return null;
  const date = new Date(input.fetchedAt);
  const stand = Number.isNaN(date.getTime()) ? 'unbekannt' : date.toLocaleDateString('de-DE');
  return { stand, items };
}

function buildFundamentalsBlock(fund) {
  return (
    `VERIFIZIERTE FUNDAMENTALDATEN (Yahoo Finance Stand: ${fund.stand}): ` +
    'Nutze für KGV, Dividendenrendite, aktuellen Kurs und 52-Wochen-Spanne zwingend die folgenden vorab abgerufenen ' +
    'Echtzeit-Daten statt eigener Schätzungen. Nur wenn ein Feld hier null ist oder eine Position fehlt, darfst du Werte annehmen oder schätzen und kennzeichnest sie mit ~. ' +
    'Hinweise: dividendYield ist in Prozent angegeben, Kurse und Dividenden je Aktie sind in der Währung des Feldes currency, ' +
    'trailingPE ist das aktuelle KGV, forwardPE das erwartete KGV. Ordne die Daten über die ISIN den Positionen im Dokument zu: ' +
    JSON.stringify(fund.items)
  );
}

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

  const { fileBase64, mimeType, systemPrompt, model, fundamentalsData } = body || {};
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

  const fund = sanitizeFundamentals(fundamentalsData);
  const finalSystemPrompt = fund ? `${systemPrompt}\n\n${buildFundamentalsBlock(fund)}` : systemPrompt;

  const payload = {
    systemInstruction: { parts: [{ text: finalSystemPrompt }] },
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
