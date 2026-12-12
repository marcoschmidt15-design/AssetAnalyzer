// Vercel Serverless Function (ES Module): sendet Dokument + System-Prompt an Gemini.
//
// Aufbau: Konstanten -> Aufbereitung der Fundamentaldaten für den Prompt -> HTTP-Handler (Validierung, Gemini-Aufruf).
// Hinweis: Lege im Projekt-Root eine package.json mit { "type": "module" } an.

const ALLOWED_MODELS = ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-4-hydrogen'];
const DEFAULT_MODEL = 'gemini-3.8-flash';
const ALLOWED_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];
// Vercel erlaubt ca. 4,5 MB Request-Body; Base64 ist ~33 % größer als die Originaldatei.
const MAX_BASE64_LENGTH = 4.2 * 1024 * 1024;
const MAX_FILES = 5;

export const maxDuration = 60;

export const config = {
  maxDuration: 60,
};

const FUNDAMENTALS_FIELDS = [
  'isin', 'symbol', 'name', 'quoteType', 'currency', 'currentPrice', 'trailingPE', 'forwardPE',
  'dividendYield', 'trailingAnnualDividendRate', 'marketCap', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow',
  'targetMeanPrice', 'recommendationKey',
  'priceChange1d', 'priceChange1w', 'priceChange1m', 'priceChange3m', 'priceChange1y', 'priceChange3y',
  'sector', 'industry', 'pegRatio', 'priceToBook', 'revenueGrowth', 'operatingMargins', 'profitMargins', 'returnOnEquity',
  'debtToEquity', 'payoutRatio', 'beta', 'earningsGrowth', 'freeCashflow', 'enterpriseToEbitda', 'targetLowPrice',
  'targetHighPrice', 'numberOfAnalystOpinions',
  'revenueHistory', 'ebitHistory', 'revenueEstimateNextYear',
];

// Übernimmt nur bekannte Felder mit einfachen Typen (keine freien Texte ins Prompt schleusen)
function sanitizeFundamentals(input) {
  if (!input || !Array.isArray(input.data)) return null;
  const items = input.data
    .filter((d) => d && d.status === 'ok')
    .slice(0, 80)
    .map((d) => {
      const out = {};
      for (const key of FUNDAMENTALS_FIELDS) {
        const v = d[key];
        if (Array.isArray(v)) {
          // Jahreswerte: nur Jahr und Wert, höchstens die letzten drei Jahre
          out[key] = v.filter((e) => e && Number.isFinite(e.year) && Number.isFinite(e.value)).slice(-3).map((e) => ({ year: e.year, value: e.value }));
        } else {
          out[key] = typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' ? v.slice(0, 80) : null;
        }
      }
      return out;
    });
  if (items.length === 0) return null;
  const date = new Date(input.fetchedAt);
  const stand = Number.isNaN(date.getTime()) ? 'unbekannt' : date.toLocaleDateString('de-DE');
  return { stand, items };
}

function buildFundamentalsPromptBlock(verifiedFundamentals) {
  return (
    `VERIFIZIERTE FUNDAMENTALDATEN (Yahoo Finance Stand: ${verifiedFundamentals.stand}): ` +
    'Nutze für KGV, Dividendenrendite, aktuellen Kurs und 52-Wochen-Spanne zwingend die folgenden vorab abgerufenen ' +
    'Echtzeit-Daten statt eigener Schätzungen. Nur wenn ein Feld hier null ist oder eine Position fehlt, darfst du Werte annehmen oder schätzen und kennzeichnest sie mit ~. ' +
    'Hinweise: dividendYield ist in Prozent angegeben, Kurse und Dividenden je Aktie sind in der Währung des Feldes currency, ' +
    'trailingPE ist das aktuelle KGV, forwardPE das erwartete KGV. revenueHistory und ebitHistory sind Jahreswerte (year, value) in der Währung des Wertes, älteste Jahre zuerst; revenueEstimateNextYear ist die Umsatzschätzung für das Folgejahr. Nutze diese Reihen für Umsatz- und Gewinnwachstum. Wachstumsraten, Margen, returnOnEquity, returnOnAssets und payoutRatio sind Dezimalbrüche (0,245 = 24,5 %), debtToEquity ist bereits in Prozent. Ordne die Daten über die ISIN den Positionen im Dokument zu: ' +
    JSON.stringify(verifiedFundamentals.items)
  );
}

/** Übernimmt nur die Marktwerte als Zahlen bzw. kurze Texte (keine freien Texte ins Prompt schleusen). */
function sanitizeMarketStatus(input) {
  if (!input || typeof input !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const quote = (q) => (q && typeof q === 'object' ? { price: num(q.price), fiveDaysAgo: num(q.fiveDaysAgo) } : null);
  const fng = input.fearAndGreed && typeof input.fearAndGreed === 'object' ? input.fearAndGreed : null;
  const market = {
    signal: typeof input.signal === 'string' ? input.signal.slice(0, 20) : 'UNKNOWN',
    fearAndGreed: fng ? { score: num(fng.score), rating: typeof fng.rating === 'string' ? fng.rating.slice(0, 30) : null, previousWeek: num(fng.previousWeek) } : null,
    vix: quote(input.vix),
    us10y: quote(input.us10y),
    sp500: quote(input.sp500),
  };
  const date = new Date(input.fetchedAt);
  market.stand = Number.isNaN(date.getTime()) ? 'unbekannt' : date.toLocaleString('de-DE');
  return market;
}

/** Baut den Prompt-Abschnitt mit den aktuellen Marktdaten (Stimmung und Makro-Kontext). */
function buildMarketPromptBlock(market) {
  return (
    `AKTUELLE MARKTDATEN (Stand: ${market.stand}): ` +
    'Nutze diese Werte für die Einordnung der Marktlage, des Risikos und der Einstiegszeitpunkte (insbesondere im Szenario- und Risikomodul). ' +
    'Signal EXTREME_FEAR bedeutet antizyklische Chancen prüfen, EXTREME_GREED bedeutet Vorsicht bei Neueinstiegen. ' +
    'fearAndGreed.score ist der CNN Fear & Greed Index (0 bis 100), vix.price der VIX-Schwankungsindex, us10y.price die Rendite der US-Staatsanleihe mit 10 Jahren in Prozent, sp500.price der S&P 500. ' +
    'Vergleichswerte von vor einer Woche stehen in previousWeek bzw. fiveDaysAgo. Werte mit null sind nicht verfügbar; erfinde sie nicht: ' +
    JSON.stringify(market)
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

  const { files: rawFiles, fileBase64: legacyBase64, mimeType: legacyMimeType, systemPrompt, model, fundamentalsData, marketStatus } = body || {};
  // Neu: mehrere Dateien als "files"; ältere Clients senden eine einzelne Datei
  const files = Array.isArray(rawFiles) ? rawFiles : legacyBase64 ? [{ fileBase64: legacyBase64, mimeType: legacyMimeType }] : [];
  const selectedModel = model || DEFAULT_MODEL;

  if (!ALLOWED_MODELS.includes(selectedModel)) {
    return res.status(400).json({ error: 'Unbekanntes Modell. Erlaubt: ' + ALLOWED_MODELS.join(', ') + '.' });
  }
  if (files.length === 0) {
    return res.status(400).json({ error: 'Es wurde keine Datei übermittelt.' });
  }
  if (files.length > MAX_FILES) {
    return res.status(400).json({ error: `Zu viele Dateien (maximal ${MAX_FILES}).` });
  }
  let totalBase64Length = 0;
  for (const file of files) {
    if (!file || typeof file.fileBase64 !== 'string' || !file.fileBase64) {
      return res.status(400).json({ error: 'Eine der Dateien ist leer oder ungültig.' });
    }
    if (!ALLOWED_MIME_TYPES.includes(file.mimeType)) {
      return res.status(400).json({ error: 'Dateityp nicht unterstützt. Erlaubt sind PDF, PNG und JPG.' });
    }
    totalBase64Length += file.fileBase64.length;
  }
  if (totalBase64Length > MAX_BASE64_LENGTH) {
    return res.status(413).json({ error: 'Die Dateien sind zusammen zu groß (maximal ca. 4 MB).' });
  }
  if (!systemPrompt || typeof systemPrompt !== 'string' || !systemPrompt.trim()) {
    return res.status(400).json({ error: 'Der System-Prompt ist leer.' });
  }

  const verifiedFundamentals = sanitizeFundamentals(fundamentalsData);
  const verifiedMarket = sanitizeMarketStatus(marketStatus);
  let systemPromptWithFundamentals = verifiedFundamentals ? `${systemPrompt}\n\n${buildFundamentalsPromptBlock(verifiedFundamentals)}` : systemPrompt;
  if (verifiedMarket) systemPromptWithFundamentals += `\n\n${buildMarketPromptBlock(verifiedMarket)}`;

  const geminiRequestBody = {
    systemInstruction: { parts: [{ text: systemPromptWithFundamentals }] },
    contents: [
      {
        role: 'user',
        parts: [
          ...files.map((file) => ({ inlineData: { mimeType: file.mimeType, data: file.fileBase64 } })),
          { text: files.length > 1
            ? 'Analysiere alle hochgeladenen Dokumente gemeinsam als zusammengehöriges Depot gemäß deinen Anweisungen.'
            : 'Analysiere das hochgeladene Dokument gemäß deinen Anweisungen.' },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: 'low' },
    },
  };

  try {
    const geminiEndpointUrl = `https://generativelanguage.googleapis.com/v1beta/models/${selectedModel}:generateContent`;
    const response = await fetch(geminiEndpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(geminiRequestBody),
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
