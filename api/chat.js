
// Vercel Serverless Function (ES Module): Rückfragen zu einer bestehenden Analyse (Gemini).
// Benötigt in package.json: { "type": "module" } und die Umgebungsvariable GEMINI_API_KEY.

const ALLOWED_MODELS = ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-helium'];
const DEFAULT_MODEL = 'gemini-3.8-flash';
const MAX_MESSAGES = 30;
const MAX_TEXT_LENGTH = 2000;
const MAX_ANALYSIS_LENGTH = 60000;

const toNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Nur POST ist erlaubt.' });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Der Server ist nicht konfiguriert (GEMINI_API_KEY fehlt).' });
  }

  const { messages, analysis, holdings, currency, model } = req.body || {};
  const selectedModel = model || DEFAULT_MODEL;
  if (!ALLOWED_MODELS.includes(selectedModel)) {
    return res.status(400).json({ error: 'Unbekanntes Modell.' });
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    return res.status(400).json({ error: 'Der Gesprächsverlauf ist ungültig.' });
  }
  const validMessages = messages.every((m) => m && (m.role === 'user' || m.role === 'model')
    && typeof m.text === 'string' && m.text.trim() && m.text.length <= MAX_TEXT_LENGTH);
  if (!validMessages || messages[messages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'Die Frage ist ungültig.' });
  }
  if (typeof analysis !== 'string' || !analysis.trim() || analysis.length > MAX_ANALYSIS_LENGTH) {
    return res.status(400).json({ error: 'Es liegt keine Analyse vor, zu der Rückfragen gestellt werden können.' });
  }

  const depot = (Array.isArray(holdings) ? holdings : []).slice(0, 200).map((h) => ({
    name: String((h && h.name) || '').slice(0, 120),
    isin: typeof h?.isin === 'string' ? h.isin.slice(0, 12) : null,
    quantity: toNumber(h?.quantity),
    pricePerUnit: toNumber(h?.pricePerUnit),
    value: toNumber(h?.value),
  }));

  const systemText = 'Du beantwortest Rückfragen zu einer bereits erstellten Depotanalyse auf Deutsch. '
    + 'Stütze dich auf die Analyse und die Depotdaten. Erfinde keine Zahlen. '
    + 'Steht eine Antwort nicht in der Analyse oder in den Depotdaten, sag das ehrlich. Antworte knapp und sachlich.\n\n'
    + 'ANALYSE:\n' + analysis
    + (depot.length ? '\n\nDEPOTDATEN (Währung ' + (currency || 'unbekannt') + '):\n' + JSON.stringify(depot) : '');

  const geminiRequestBody = {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: messages.map((m) => ({ role: m.role === 'model' ? 'model' : 'user', parts: [{ text: m.text }] })),
    generationConfig: {
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: 'low' },
    },
  };

  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${selectedModel}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(geminiRequestBody),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const apiMessage = data?.error?.message || `HTTP ${response.status}`;
      return res.status(response.status === 429 ? 429 : 502).json({ error: `Gemini-API-Fehler: ${apiMessage}` });
    }
    if (data?.promptFeedback?.blockReason) {
      return res.status(422).json({ error: `Die Frage wurde von Gemini blockiert (${data.promptFeedback.blockReason}).` });
    }
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) {
      return res.status(502).json({ error: 'Gemini hat keine Antwort geliefert. Bitte versuche es erneut.' });
    }
    return res.status(200).json({ answer: text });
  } catch (err) {
    return res.status(500).json({ error: 'Die Rückfrage konnte nicht beantwortet werden: ' + (err.message || 'unbekannter Fehler') });
  }
}
