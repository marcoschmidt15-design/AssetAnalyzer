// Vercel Serverless Function (ES Module): Marktstatus
// Holt CNN Fear & Greed, VIX, US-10-Jahres-Rendite (^TNX) und S&P 500 (^GSPC).
// Kein Gemini-Aufruf. Benötigt in package.json: { "type": "module" }

export const maxDuration = 30;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 8000;
const CNN_FEAR_GREED_URL = 'https://production.dataviz.cnn.io/index/fearandgreed/graphdata';
const YAHOO_CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
// Leitzinsen: FRED (monatlicher Effektivzins der Fed) und EZB-Einlagesatz (Data Portal, täglich)
const FED_FUNDS_CSV_URL = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFF'; // täglicher Effective Federal Funds Rate
const ECB_DEPOSIT_RATE_CSV_URL = 'https://data-api.ecb.europa.eu/service/data/FM/D.U2.EUR.4F.KR.DFR.LEV?format=csvdata&lastNObservations=2';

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

/** Lädt Text (CSV) mit Zeitlimit. */
async function fetchText(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/csv' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** Liest aus einer CSV-Zeitreihe den letzten und den vorletzten gültigen Wert (Datum, Wert). */
function parseRateSeries(csv) {
  const lines = csv.trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.replace(/"/g, '').trim());
  const dateIndex = header.findIndex((h) => /^(observation_date|DATE|TIME_PERIOD)$/i.test(h));
  const exactValue = header.findIndex((h) => /^(DFF|FEDFUNDS|OBS_VALUE)$/i.test(h));
  const valueIndex = exactValue >= 0 ? exactValue : header.findIndex((h, i) => i !== dateIndex && h !== '');
  if (dateIndex < 0 || valueIndex < 0) throw new Error('CSV-Format unerwartet');
  const rows = lines.slice(1)
    .map((line) => line.split(',').map((c) => c.replace(/"/g, '').trim()))
    .map((cells) => ({ date: cells[dateIndex], value: Number(cells[valueIndex]) }))
    .filter((row) => row.date && Number.isFinite(row.value));
  if (rows.length === 0) throw new Error('keine Werte');
  const last = rows[rows.length - 1];
  return { rate: last.value, date: last.date, previous: rows.length > 1 ? rows[rows.length - 2].value : null };
}

const FRED_API_KEY = process.env.FRED_API_KEY;

/** Tagesgeldsatz der Fed (DFF): zuerst über die FRED-API (benötigt FRED_API_KEY), sonst über das CSV. */
async function fetchFedFundsRate() {
  if (FRED_API_KEY) {
    const url = `https://api.stlouisfed.org/fred/series/observations?series_id=DFF&api_key=${encodeURIComponent(FRED_API_KEY)}&file_type=json&sort_order=desc&limit=10`;
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`FRED-API HTTP ${response.status}`);
    const json = await response.json();
    const rows = (json.observations || [])
      .filter((o) => o.value !== '.' && Number.isFinite(Number(o.value)))
      .map((o) => ({ date: o.date, value: Number(o.value) }));
    if (rows.length === 0) throw new Error('keine Werte');
    return { rate: rows[0].value, date: rows[0].date, previous: rows.length > 1 ? rows[1].value : null };
  }
  try {
    return parseRateSeries(await fetchText(FED_FUNDS_CSV_URL));
  } catch (err) {
    throw new Error(`CSV ${err.message} (FRED_API_KEY fehlt oder ist ungültig)`);
  }
}

async function fetchEcbDepositRate() {
  return parseRateSeries(await fetchText(ECB_DEPOSIT_RATE_CSV_URL));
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
  const [fearGreedOutcome, vixOutcome, us10yOutcome, sp500Outcome, fedOutcome, ecbOutcome] = await Promise.allSettled([
    fetchFearAndGreed(),
    fetchYahooQuote('^VIX'),
    fetchYahooQuote('^TNX'),
    fetchYahooQuote('^GSPC'),
    fetchFedFundsRate(),
    fetchEcbDepositRate(),
  ]);

  const valueFrom = (outcome) => (outcome.status === 'fulfilled' ? outcome.value : null);
  const sources = [
    ['Fear & Greed', fearGreedOutcome],
    ['VIX', vixOutcome],
    ['US-Rendite', us10yOutcome],
    ['S&P 500', sp500Outcome],
    ['Fed-Leitzins', fedOutcome],
    ['EZB-Einlagesatz', ecbOutcome],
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
    fedFunds: valueFrom(fedOutcome),
    ecbDeposit: valueFrom(ecbOutcome),
    errors,
  });
}
