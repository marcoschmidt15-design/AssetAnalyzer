// Vercel Serverless Function (ES Module): Marktstatus
// Holt CNN Fear & Greed, VIX, US-10-Jahres-Rendite (^TNX) und S&P 500 (^GSPC).
// Kein Gemini-Aufruf. Benötigt in package.json: { "type": "module" }

export const maxDuration = 30;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 8000;
const CNN_FEAR_GREED_URL = 'https://production.dataviz.cnn.io/index/fearandgreed/graphdata';
const YAHOO_CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';

// Schwellen für das Gesamtsignal
const FEAR_SCORE_MAX = 25;
const VIX_FEAR_MIN = 30;
const GREED_SCORE_MIN = 75;
const VIX_GREED_MAX = 13;

/** Lädt JSON mit Browser-Kopfzeilen und Zeitlimit; wirft bei Fehlern eine kurze Meldung. */
async function fetchJson(url, extraHeaders = {}) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...extraHeaders },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const toNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const roundOneDecimal = (value) => (toNumber(value) === null ? null : Math.round(value * 10) / 10);

/** CNN Fear & Greed Index (Score 0 bis 100) mit Vergleichswerten. */
async function fetchFearAndGreed() {
  const data = await fetchJson(CNN_FEAR_GREED_URL, { Referer: 'https://edition.cnn.com/' });
  const index = data?.fear_and_greed;
  if (!index) throw new Error('Feld fear_and_greed fehlt in der Antwort');
  return {
    score: roundOneDecimal(index.score),
    rating: typeof index.rating === 'string' ? index.rating : null,
    previousClose: roundOneDecimal(index.previous_close),
    previousWeek: roundOneDecimal(index.previous_1_week),
    previousMonth: roundOneDecimal(index.previous_1_month),
  };
}

/** Aktueller Kurs und Schlusskurs vor etwa fünf Handelstagen (erster Wert der 5-Tage-Spanne). */
async function fetchYahooQuote(symbol) {
  const data = await fetchJson(`${YAHOO_CHART_URL}${encodeURIComponent(symbol)}?interval=1d&range=5d`);
  const result = data?.chart?.result?.[0];
  if (!result?.meta) throw new Error(`Keine Daten für ${symbol}`);
  const closes = (result.indicators?.quote?.[0]?.close ?? []).filter((close) => toNumber(close) !== null);
  return {
    price: toNumber(result.meta.regularMarketPrice),
    previousClose: toNumber(result.meta.chartPreviousClose),
    fiveDaysAgo: closes.length > 0 ? closes[0] : null,
  };
}

/** Gesamtsignal aus Fear & Greed und VIX. Angst hat Vorrang vor Gier; fehlende Werte zählen nicht. */
function deriveMarketSignal(fearGreedScore, vixPrice) {
  if (fearGreedScore === null && vixPrice === null) return 'UNKNOWN';
  const fear =
    (fearGreedScore !== null && fearGreedScore <= FEAR_SCORE_MAX) || (vixPrice !== null && vixPrice >= VIX_FEAR_MIN);
  if (fear) return 'EXTREME_FEAR';
  const greed =
    (fearGreedScore !== null && fearGreedScore >= GREED_SCORE_MIN) || (vixPrice !== null && vixPrice <= VIX_GREED_MAX);
  if (greed) return 'EXTREME_GREED';
  return 'NEUTRAL';
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Methode nicht erlaubt. Bitte GET verwenden.' });
  }

  // Alle Quellen parallel; ein Fehler blockiert die übrigen nicht
  const [fearGreedOutcome, vixOutcome, us10yOutcome, sp500Outcome] = await Promise.allSettled([
    fetchFearAndGreed(),
    fetchYahooQuote('^VIX'),
    fetchYahooQuote('^TNX'),
    fetchYahooQuote('^GSPC'),
  ]);

  const valueFrom = (outcome) => (outcome.status === 'fulfilled' ? outcome.value : null);
  const sources = [
    ['Fear & Greed', fearGreedOutcome],
    ['VIX', vixOutcome],
    ['US-Rendite', us10yOutcome],
    ['S&P 500', sp500Outcome],
  ];
  const errors = sources
    .filter(([, outcome]) => outcome.status === 'rejected')
    .map(([name, outcome]) => `${name}: ${outcome.reason?.message || 'nicht erreichbar'}`);

  const fearAndGreed = valueFrom(fearGreedOutcome);
  const vix = valueFrom(vixOutcome);

  // Kurz zwischenspeichern, damit Abrufe nicht bei jedem Klick die Quellen belasten
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return res.status(200).json({
    fetchedAt: new Date().toISOString(),
    signal: deriveMarketSignal(fearAndGreed?.score ?? null, vix?.price ?? null),
    fearAndGreed,
    vix,
    us10y: valueFrom(us10yOutcome),
    sp500: valueFrom(sp500Outcome),
    errors,
  });
}
