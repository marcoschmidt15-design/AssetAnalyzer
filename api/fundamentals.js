// Vercel Serverless Function (ES Module): ISIN -> Yahoo-Symbol -> Fundamentaldaten. Kein Gemini-Aufruf.
// Benötigt in package.json: { "type": "module" }
//
// Aufbau dieser Datei
//   1. Konstanten und Yahoo-Zugriff   (Session mit Cookie/Crumb, fetchYahooJson)
//   2. Abfragen                       (searchYahooSymbol, fetchQuoteSummary, fetchQuoteEndpoint, sumTrailingDividends)
//   3. Pro-ISIN-Abläufe               (resolveIsin, fetchMetricsForSymbol, resolveAndFetchIsin)
//   4. HTTP-Handler                   (Modi: "resolve", "details" und ohne mode = beides)

export const maxDuration = 60;

export const config = {
  maxDuration: 60,
};

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const MAX_ITEMS_PER_REQUEST = 60;
const SUPPORTED_QUOTE_TYPES = ['EQUITY', 'ETF', 'MUTUALFUND']; // Aktien, ETFs und Fonds
const PARALLEL_REQUESTS = 5; // parallele Abfragen pro Runde, schont das Yahoo-Rate-Limit

// Session (Cookie + Crumb) bleibt bei warmen Instanzen erhalten
let yahooSession = null;

class YahooError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function getYahooSession(force = false) {
  if (yahooSession && !force) return yahooSession;
  try {
    const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': BROWSER_USER_AGENT }, redirect: 'manual' });
    const setCookies =
      typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
    const cookie = setCookies
      .filter(Boolean)
      .map((c) => c.split(';')[0])
      .join('; ');
    const cr = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'User-Agent': BROWSER_USER_AGENT, Cookie: cookie },
    });
    const crumb = cr.ok ? (await cr.text()).trim() : '';
    yahooSession = { cookie, crumb: crumb && !crumb.includes('<') ? crumb : '' };
  } catch {
    yahooSession = { cookie: '', crumb: '' };
  }
  return yahooSession;
}

async function fetchYahooJson(url, withSession = false) {
  const headers = { 'User-Agent': BROWSER_USER_AGENT, Accept: 'application/json' };
  let finalUrl = url;
  if (withSession) {
    const s = await getYahooSession();
    if (s.cookie) headers.Cookie = s.cookie;
    if (s.crumb) finalUrl += `${url.includes('?') ? '&' : '?'}crumb=${encodeURIComponent(s.crumb)}`;
  }
  const res = await fetch(finalUrl, { headers });
  if (res.status === 429) throw new YahooError('Yahoo-Rate-Limit erreicht', 429);
  if (res.status === 401 || res.status === 403) throw new YahooError('Yahoo hat die Anfrage abgelehnt', res.status);
  if (!res.ok) throw new YahooError(`Yahoo-Fehler HTTP ${res.status}`, res.status);
  return res.json();
}

const rawValue = (v) => {
  const x = v && typeof v === 'object' ? v.raw : v;
  return x === undefined || x === '' || (typeof x === 'number' && !Number.isFinite(x)) ? null : x;
};
const roundTo = (v, digits = 2) => (typeof v === 'number' ? Math.round(v * 10 ** digits) / 10 ** digits : null);

// Schritt A: ISIN -> Yahoo-Symbol
async function searchYahooSymbol(isin) {
  const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=1&newsCount=0`;
  const data = await fetchYahooJson(url);
  const q = data?.quotes?.[0];
  if (!q?.symbol) return null;
  return {
    symbol: q.symbol,
    name: q.longname || q.shortname || null,
    quoteType: q.quoteType || null,
  };
}

// Schritt B1: quoteSummary
// Zusätzliche Kennzahlen: Zielfeld -> Fundstellen in quoteSummary (die erste mit Wert gewinnt).
// Werte bleiben unverändert (Dezimalbrüche bei Margen und Wachstum, Datumsangaben als Unix-Sekunden).
const EXTRA_FIGURE_SOURCES = {
  sector: ['assetProfile.sector'],
  industry: ['assetProfile.industry'],
  pegRatio: ['defaultKeyStatistics.pegRatio'],
  priceToBook: ['defaultKeyStatistics.priceToBook'],
  revenueGrowth: ['financialData.revenueGrowth'],
  operatingMargins: ['financialData.operatingMargins'],
  profitMargins: ['financialData.profitMargins'],
  returnOnEquity: ['financialData.returnOnEquity'],
  debtToEquity: ['financialData.debtToEquity'],
  payoutRatio: ['summaryDetail.payoutRatio'],
  previousClose: ['summaryDetail.previousClose', 'price.regularMarketPreviousClose'],
  open: ['summaryDetail.open', 'price.regularMarketOpen'],
  dayLow: ['summaryDetail.dayLow', 'price.regularMarketDayLow'],
  dayHigh: ['summaryDetail.dayHigh', 'price.regularMarketDayHigh'],
  fiftyDayAverage: ['summaryDetail.fiftyDayAverage'],
  twoHundredDayAverage: ['summaryDetail.twoHundredDayAverage'],
  regularMarketVolume: ['price.regularMarketVolume', 'summaryDetail.volume'],
  averageVolume: ['summaryDetail.averageVolume'],
  beta: ['summaryDetail.beta', 'defaultKeyStatistics.beta'],
  enterpriseValue: ['defaultKeyStatistics.enterpriseValue'],
  priceToSalesTrailing12Months: ['summaryDetail.priceToSalesTrailing12Months'],
  enterpriseToRevenue: ['defaultKeyStatistics.enterpriseToRevenue'],
  enterpriseToEbitda: ['defaultKeyStatistics.enterpriseToEbitda'],
  totalRevenue: ['financialData.totalRevenue'],
  revenuePerShare: ['financialData.revenuePerShare'],
  grossMargins: ['financialData.grossMargins'],
  ebitda: ['financialData.ebitda'],
  netIncomeToCommon: ['defaultKeyStatistics.netIncomeToCommon'],
  trailingEps: ['defaultKeyStatistics.trailingEps'],
  forwardEps: ['defaultKeyStatistics.forwardEps'],
  earningsGrowth: ['financialData.earningsGrowth'],
  returnOnAssets: ['financialData.returnOnAssets'],
  totalCash: ['financialData.totalCash'],
  totalDebt: ['financialData.totalDebt'],
  currentRatio: ['financialData.currentRatio'],
  quickRatio: ['financialData.quickRatio'],
  freeCashflow: ['financialData.freeCashflow'],
  operatingCashflow: ['financialData.operatingCashflow'],
  dividendRate: ['summaryDetail.dividendRate'],
  exDividendDate: ['summaryDetail.exDividendDate', 'calendarEvents.exDividendDate'],
  sharesOutstanding: ['defaultKeyStatistics.sharesOutstanding'],
  floatShares: ['defaultKeyStatistics.floatShares'],
  heldPercentInsiders: ['defaultKeyStatistics.heldPercentInsiders'],
  heldPercentInstitutions: ['defaultKeyStatistics.heldPercentInstitutions'],
  shortRatio: ['defaultKeyStatistics.shortRatio'],
  shortPercentOfFloat: ['defaultKeyStatistics.shortPercentOfFloat'],
  targetLowPrice: ['financialData.targetLowPrice'],
  targetHighPrice: ['financialData.targetHighPrice'],
  numberOfAnalystOpinions: ['financialData.numberOfAnalystOpinions'],
  earningsDate: ['calendarEvents.earnings.earningsDate.0'],
};

/** Liest einen Pfad wie "financialData.revenueGrowth" aus den Yahoo-Modulen und entpackt { raw }-Werte. */
function pickFirstValue(modules, paths) {
  for (const path of paths) {
    const value = path.split('.').reduce((node, part) => (node === undefined || node === null ? undefined : node[part]), modules);
    const unwrapped = rawValue(value);
    if (unwrapped !== null && unwrapped !== undefined) return typeof unwrapped === 'string' ? unwrapped.slice(0, 80) : unwrapped;
  }
  return null;
}

/** Durchschnittliche Umsatzschätzung der Analysten für das nächste Geschäftsjahr (Periode "+1y"); sonst null. */
function findNextYearRevenueEstimate(earningsTrend) {
  const entry = (earningsTrend?.trend || []).find((item) => item?.period === '+1y');
  const value = rawValue(entry?.revenueEstimate?.avg);
  return typeof value === 'number' ? value : null;
}

/** Umsatz und EBIT der letzten drei Geschäftsjahre aus Yahoos Zeitreihen-Endpoint (älteste zuerst); leere Reihen ergeben null. */
const PRICE_CHANGE_PERIODS = [
  ['priceChange1d', 1], ['priceChange1w', 7], ['priceChange1m', 30],
  ['priceChange3m', 91], ['priceChange1y', 365], ['priceChange3y', 1095],
];

/** Prozentuale Kursveränderung je Zeitraum (Tag, Woche, Monat, 3 Monate, Jahr, 3 Jahre) aus der Tageskursreihe. */
/** Monatskurse der letzten 5 Jahre: Abstand des aktuellen Kurses zum höchsten Monatskurs (negativ = darunter) und Verlauf für das Diagramm. */
async function fetchFiveYearPrices(symbol) {
  const data = await fetchYahooJson(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1mo&range=5y`);
  const result = data?.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0] || {};
  const timestamps = result?.timestamp || [];
  const highs = (quote.high || []).filter((v) => typeof v === 'number' && v > 0);
  const priceHistory = timestamps
    .map((t, i) => ({ t, c: typeof quote.close?.[i] === 'number' && quote.close[i] > 0 ? Math.round(quote.close[i] * 100) / 100 : null }))
    .filter((p) => p.c !== null);
  if (highs.length === 0) return { belowAllTimeHigh: null, priceHistory };
  const allTimeHigh = Math.max(...highs);
  const closes = (quote.close || []).filter((v) => typeof v === 'number' && v > 0);
  const current = typeof result?.meta?.regularMarketPrice === 'number' ? result.meta.regularMarketPrice : closes[closes.length - 1];
  const belowAllTimeHigh = Number.isFinite(current) ? roundTo((current / allTimeHigh - 1) * 100) : null;
  return { belowAllTimeHigh, priceHistory };
}

async function fetchPriceChanges(symbol) {
  const data = await fetchYahooJson(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3y`);
  const result = data?.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const points = timestamps.map((t, i) => ({ t, c: closes[i] })).filter((p) => typeof p.c === 'number' && p.c > 0);
  if (points.length < 2) return {};
  const last = points[points.length - 1];
  const changes = {};
  for (const [field, days] of PRICE_CHANGE_PERIODS) {
    const base = days === 1 ? points[points.length - 2] : [...points].reverse().find((p) => p.t <= last.t - days * 86400);
    changes[field] = base ? roundTo((last.c / base.c - 1) * 100) : null;
  }
  return changes;
}

/** Jahreswerte für Umsatz und EBIT: zuerst über die Zeitreihen, bei Lücken über die Gewinn-und-Verlust-Historie der Kurs-Zusammenfassung. */
async function fetchAnnualHistory(symbol) {
  // Zeitreihen liefern EBIT oft, Umsatz manchmal nicht: fehlt der Umsatz, wird er über die Gewinn-und-Verlust-Historie ergänzt
  let series = { revenueHistory: null, ebitHistory: null };
  try {
    series = await fetchAnnualHistoryFromTimeseries(symbol);
  } catch (err) {
    if (err.status === 429) throw err;
  }
  if (!series.revenueHistory) {
    try {
      const alt = await fetchAnnualHistoryFromIncomeStatements(symbol);
      series = { revenueHistory: alt.revenueHistory, ebitHistory: series.ebitHistory || alt.ebitHistory };
    } catch (err) {
      if (err.status === 429) throw err;
    }
  }
  return series;
}

/** Gewinn-und-Verlust-Historie (Umsatz, EBIT) der letzten Geschäftsjahre aus der Kurs-Zusammenfassung. */
async function fetchAnnualHistoryFromIncomeStatements(symbol) {
  const data = await fetchYahooJson(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=incomeStatementHistory`, true);
  const statements = data?.quoteSummary?.result?.[0]?.incomeStatementHistory?.incomeStatementHistory || [];
  const toSeries = (field) => statements
    .map((st) => ({
      year: new Date(((st.endDate && st.endDate.raw) || 0) * 1000).getUTCFullYear(),
      value: st[field] && typeof st[field].raw === 'number' ? st[field].raw : null,
    }))
    .filter((e) => e.year > 0 && e.value !== null)
    .sort((a, b) => a.year - b.year)
    .slice(-3);
  const revenue = toSeries('totalRevenue');
  const ebit = toSeries('ebit');
  return { revenueHistory: revenue.length ? revenue : null, ebitHistory: ebit.length ? ebit : null };
}

/** Jahreswerte für Umsatz und EBIT über die Zeitreihen-Schnittstelle. */
async function fetchAnnualHistoryFromTimeseries(symbol) {
  const now = Math.floor(Date.now() / 1000);
  const url = `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}?type=annualTotalRevenue,annualEBIT&merge=false&padTimeSeries=true&period1=${now - 6 * 365 * 86400}&period2=${now}`;
  const data = await fetchYahooJson(url, true);
  const results = data?.timeseries?.result || [];
  const readSeries = (type) => {
    const node = results.find((item) => item?.meta?.type?.[0] === type);
    const entries = Array.isArray(node?.[type]) ? node[type] : [];
    const series = entries
      .filter((entry) => entry?.asOfDate && typeof entry?.reportedValue?.raw === 'number')
      .map((entry) => ({ year: Number(String(entry.asOfDate).slice(0, 4)), value: entry.reportedValue.raw }))
      .sort((a, b) => a.year - b.year)
      .slice(-3);
    return series.length > 0 ? series : null;
  };
  return { revenueHistory: readSeries('annualTotalRevenue'), ebitHistory: readSeries('annualEBIT') };
}

async function fetchQuoteSummary(symbol) {
  const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(
    symbol
  )}?modules=summaryDetail,defaultKeyStatistics,price,financialData,assetProfile,calendarEvents,earningsTrend`;
  const data = await fetchYahooJson(url, true);
  const r = data?.quoteSummary?.result?.[0];
  if (!r) throw new YahooError('Keine Daten in quoteSummary', 404);
  const sd = r.summaryDetail || {};
  const ks = r.defaultKeyStatistics || {};
  const pr = r.price || {};
  const fd = r.financialData || {};
  const modules = { summaryDetail: sd, defaultKeyStatistics: ks, price: pr, financialData: fd, assetProfile: r.assetProfile || {}, calendarEvents: r.calendarEvents || {}, earningsTrend: r.earningsTrend || {} };
  const extraFigures = Object.fromEntries(Object.entries(EXTRA_FIGURE_SOURCES).map(([field, paths]) => [field, pickFirstValue(modules, paths)]));
  // Aktien: dividendYield; Fonds/ETFs: häufig yield (summaryDetail oder defaultKeyStatistics)
  const yieldFraction = rawValue(sd.dividendYield) ?? rawValue(sd.yield) ?? rawValue(ks.yield) ?? rawValue(sd.trailingAnnualDividendYield);
  return {
    ...extraFigures,
    revenueEstimateNextYear: findNextYearRevenueEstimate(r.earningsTrend),
    name: pr.longName || pr.shortName || null,
    quoteType: pr.quoteType || null,
    currency: pr.currency || sd.currency || null,
    currentPrice: rawValue(pr.regularMarketPrice) ?? rawValue(fd.currentPrice),
    trailingPE: rawValue(sd.trailingPE),
    forwardPE: rawValue(sd.forwardPE) ?? rawValue(ks.forwardPE),
    dividendYield: yieldFraction !== null ? roundTo(yieldFraction * 100) : null,
    trailingAnnualDividendRate: rawValue(sd.trailingAnnualDividendRate),
    marketCap: rawValue(sd.marketCap) ?? rawValue(pr.marketCap),
    fiftyTwoWeekHigh: rawValue(sd.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: rawValue(sd.fiftyTwoWeekLow),
    targetMeanPrice: rawValue(fd.targetMeanPrice),
    recommendationKey: fd.recommendationKey && fd.recommendationKey !== 'none' ? fd.recommendationKey : null,
  };
}

// Schritt B2 (Fallback): v7 quote
async function fetchQuoteEndpoint(symbol) {
  const url = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}`;
  const data = await fetchYahooJson(url, true);
  const q = data?.quoteResponse?.result?.[0];
  if (!q) throw new YahooError('Keine Daten in v7/quote', 404);
  // v7 liefert dividendYield bereits in Prozent
  const yieldPct = rawValue(q.dividendYield) ?? (rawValue(q.trailingAnnualDividendYield) !== null ? rawValue(q.trailingAnnualDividendYield) * 100 : null);
  return {
    previousClose: rawValue(q.regularMarketPreviousClose),
    open: rawValue(q.regularMarketOpen),
    dayLow: rawValue(q.regularMarketDayLow),
    dayHigh: rawValue(q.regularMarketDayHigh),
    fiftyDayAverage: rawValue(q.fiftyDayAverage),
    twoHundredDayAverage: rawValue(q.twoHundredDayAverage),
    regularMarketVolume: rawValue(q.regularMarketVolume),
    averageVolume: rawValue(q.averageDailyVolume3Month),
    priceToBook: rawValue(q.priceToBook),
    trailingEps: rawValue(q.epsTrailingTwelveMonths),
    forwardEps: rawValue(q.epsForward),
    dividendRate: rawValue(q.dividendRate),
    sharesOutstanding: rawValue(q.sharesOutstanding),
    earningsDate: rawValue(q.earningsTimestamp),
    name: q.longName || q.shortName || null,
    quoteType: q.quoteType || null,
    currency: q.currency || null,
    currentPrice: rawValue(q.regularMarketPrice),
    trailingPE: rawValue(q.trailingPE),
    forwardPE: rawValue(q.forwardPE),
    dividendYield: roundTo(yieldPct),
    trailingAnnualDividendRate: rawValue(q.trailingAnnualDividendRate),
    marketCap: rawValue(q.marketCap),
    fiftyTwoWeekHigh: rawValue(q.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: rawValue(q.fiftyTwoWeekLow),
    targetMeanPrice: rawValue(q.targetMeanPrice),
    recommendationKey: null,
  };
}

const BASE_RESULT_FIELDS = ['symbol', 'name', 'quoteType', 'currency', 'currentPrice', 'trailingPE', 'forwardPE', 'dividendYield', 'trailingAnnualDividendRate', 'marketCap', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow', 'targetMeanPrice', 'recommendationKey'];
const createEmptyResult = (isin) => ({
  isin,
  status: 'ok',
  ...Object.fromEntries([...BASE_RESULT_FIELDS, ...Object.keys(EXTRA_FIGURE_SOURCES), 'revenueHistory', 'ebitHistory', 'revenueEstimateNextYear'].map((field) => [field, null])),
});

// Details zu einem bereits aufgelösten Symbol (ohne erneute Suche)
async function fetchMetricsForSymbol(item) {
  let details;
  try {
    details = await fetchQuoteSummary(item.symbol);
  } catch (err) {
    if (err.status === 429) throw err;
    details = await fetchQuoteEndpoint(item.symbol);
  }
  if (details.dividendYield === null && typeof details.currentPrice === 'number' && details.currentPrice > 0) {
    try {
      const sum = await sumTrailingDividends(item.symbol);
      if (sum !== null) {
        details.dividendYield = roundTo((sum / details.currentPrice) * 100);
        if (details.trailingAnnualDividendRate === null) details.trailingAnnualDividendRate = roundTo(sum, 4);
      }
    } catch {
      // Fallback ist optional, Fehler hier lassen den Wert einfach leer
    }
  }

  // Umsatz und EBIT der letzten Jahre gibt es nur bei Aktien; Fehler hier lassen die Spalten einfach leer
  if ((details.quoteType || item.quoteType) === 'EQUITY') {
    try {
      Object.assign(details, await fetchAnnualHistory(item.symbol));
    } catch (err) {
      if (err.status === 429) throw err;
    }
  }

  // Kursveränderung je Zeitraum; Fehler lassen die Spalten einfach leer
  try {
    Object.assign(details, await fetchPriceChanges(item.symbol));
  } catch (err) {
    if (err.status === 429) throw err;
  }
  // 5-Jahres-Kurse: Abstand zum Hoch und Verlauf für das Diagramm; Fehler lassen die Felder leer
  try {
    Object.assign(details, await fetchFiveYearPrices(item.symbol));
  } catch (err) {
    if (err.status === 429) throw err;
  }

  return {
    ...createEmptyResult(item.isin),
    symbol: item.symbol,
    ...details,
    name: details.name || item.name || null,
    quoteType: details.quoteType || item.quoteType || null,
  };
}

// Nur Schritt A: ISIN -> Symbol, Name, Typ (EQUITY / ETF / ...)
async function resolveIsin(isin) {
  const r = await searchYahooSymbol(isin);
  return r ? { isin, status: 'ok', ...r } : { isin, status: 'not_found' };
}

// Beide Schritte (Kompatibilitätsmodus)
// Fallback: Yahoo liefert für viele UCITS-ETFs/Fonds keine Rendite, aber die einzelnen Ausschüttungen.
// Summe der Ausschüttungen der letzten 12 Monate (in der Handelswährung des Symbols)
async function sumTrailingDividends(symbol) {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1mo&events=div`;
  const data = await fetchYahooJson(url);
  const divs = data?.chart?.result?.[0]?.events?.dividends;
  if (!divs) return null;
  const cutoff = Date.now() / 1000 - 366 * 86400;
  const sum = Object.values(divs)
    .filter((d) => typeof d?.amount === 'number' && d.date >= cutoff)
    .reduce((acc, d) => acc + d.amount, 0);
  return sum > 0 ? sum : null;
}

async function resolveAndFetchIsin(isin) {
  const r = await searchYahooSymbol(isin);
  if (!r) return { ...createEmptyResult(isin), status: 'not_found' };
  if (r.quoteType && !SUPPORTED_QUOTE_TYPES.includes(r.quoteType)) {
    return { ...createEmptyResult(isin), status: 'skipped', symbol: r.symbol, name: r.name, quoteType: r.quoteType };
  }
  return fetchMetricsForSymbol({ isin, ...r });
}

// Verarbeitet eine Liste in kleinen parallelen Gruppen; einzelne Fehler brechen nichts ab
async function processInParallelChunks(list, worker, idOf) {
  const results = [];
  let rateLimited = false;
  for (let i = 0; i < list.length; i += PARALLEL_REQUESTS) {
    const chunk = list.slice(i, i + PARALLEL_REQUESTS);
    const settled = await Promise.allSettled(chunk.map(worker));
    settled.forEach((s, idx) => {
      if (s.status === 'fulfilled') {
        results.push(s.value);
      } else {
        const limited = s.reason?.status === 429;
        if (limited) rateLimited = true;
        results.push({
          isin: idOf(chunk[idx]),
          status: 'error',
          error: limited ? 'Yahoo-Rate-Limit' : s.reason?.message || 'Unbekannter Fehler',
        });
      }
    });
  }
  return { results, rateLimited };
}

const normalizeIsins = (input) =>
  [...new Set(input.map((i) => String(i).trim().toUpperCase()))].filter((i) => ISIN_PATTERN.test(i));

const SYMBOL_PATTERN = /^[A-Za-z0-9.\-=^]{1,24}$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Methode nicht erlaubt. Bitte POST verwenden.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Ungültiger Request-Body (kein gültiges JSON).' });
    }
  }

  // mode "resolve": { isins } -> Symbol, Name, quoteType je ISIN
  // mode "details": { items: [{ isin, symbol, name, quoteType }] } -> Kennzahlen (z. B. nur ETFs oder nur Aktien)
  // ohne mode:      { isins } -> beides in einem Schritt
  const mode = body?.mode === 'resolve' || body?.mode === 'details' ? body.mode : 'full';

  let list;
  let worker;
  let idOf = (x) => x;

  if (mode === 'details') {
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0) return res.status(400).json({ error: 'Es wurden keine Werte übermittelt.' });
    list = items
      .map((it) => ({
        isin: String(it?.isin || '').trim().toUpperCase(),
        symbol: String(it?.symbol || '').trim(),
        name: typeof it?.name === 'string' ? it.name.slice(0, 120) : null,
        quoteType: typeof it?.quoteType === 'string' ? it.quoteType.slice(0, 20) : null,
      }))
      .filter((it) => ISIN_PATTERN.test(it.isin) && SYMBOL_PATTERN.test(it.symbol) && (!it.quoteType || SUPPORTED_QUOTE_TYPES.includes(it.quoteType)));
    if (list.length === 0) return res.status(400).json({ error: 'Keine gültigen Werte im Request.' });
    worker = fetchMetricsForSymbol;
    idOf = (it) => it.isin;
  } else {
    const input = Array.isArray(body?.isins) ? body.isins : null;
    if (!input || input.length === 0) return res.status(400).json({ error: 'Es wurden keine ISINs übermittelt.' });
    list = normalizeIsins(input);
    if (list.length === 0) return res.status(400).json({ error: 'Keine gültigen ISINs im Request.' });
    worker = mode === 'resolve' ? resolveIsin : resolveAndFetchIsin;
  }

  if (list.length > MAX_ITEMS_PER_REQUEST) {
    return res.status(400).json({ error: `Zu viele Werte in einer Anfrage (maximal ${MAX_ITEMS_PER_REQUEST}).` });
  }

  const { results, rateLimited } = await processInParallelChunks(list, worker, idOf);
  const okCount = results.filter((r) => r.status === 'ok').length;

  if (okCount === 0 && rateLimited) {
    return res.status(429).json({
      error: 'Yahoo Finance hat das Rate-Limit erreicht. Bitte warte einige Minuten und versuche es erneut.',
    });
  }
  if (results.every((r) => r.status === 'error')) {
    return res.status(502).json({
      error: `Yahoo Finance konnte nicht abgefragt werden (${results[0]?.error || 'unbekannter Fehler'}). Bitte versuche es später erneut.`,
    });
  }

  return res.status(200).json({
    fetchedAt: new Date().toISOString(),
    mode,
    requested: list.length,
    found: okCount,
    data: results,
  });
}
