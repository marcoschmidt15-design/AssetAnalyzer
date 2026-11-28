// Vercel Serverless Function (ES Module): ISIN -> Yahoo-Ticker -> Fundamentaldaten
// Kein Gemini-Aufruf. Benötigt in package.json: { "type": "module" }

export const maxDuration = 60;

export const config = {
  maxDuration: 60,
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const MAX_ISINS = 60;
const SUPPORTED_TYPES = ['EQUITY', 'ETF', 'MUTUALFUND']; // Aktien, ETFs und Fonds
const CHUNK_SIZE = 5; // parallele Abfragen pro Runde, schont das Yahoo-Rate-Limit

// Session (Cookie + Crumb) bleibt bei warmen Instanzen erhalten
let session = null;

class YahooError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function getSession(force = false) {
  if (session && !force) return session;
  try {
    const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual' });
    const setCookies =
      typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
    const cookie = setCookies
      .filter(Boolean)
      .map((c) => c.split(';')[0])
      .join('; ');
    const cr = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'User-Agent': UA, Cookie: cookie },
    });
    const crumb = cr.ok ? (await cr.text()).trim() : '';
    session = { cookie, crumb: crumb && !crumb.includes('<') ? crumb : '' };
  } catch {
    session = { cookie: '', crumb: '' };
  }
  return session;
}

async function yahooGet(url, withSession = false) {
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  let finalUrl = url;
  if (withSession) {
    const s = await getSession();
    if (s.cookie) headers.Cookie = s.cookie;
    if (s.crumb) finalUrl += `${url.includes('?') ? '&' : '?'}crumb=${encodeURIComponent(s.crumb)}`;
  }
  const res = await fetch(finalUrl, { headers });
  if (res.status === 429) throw new YahooError('Yahoo-Rate-Limit erreicht', 429);
  if (res.status === 401 || res.status === 403) throw new YahooError('Yahoo hat die Anfrage abgelehnt', res.status);
  if (!res.ok) throw new YahooError(`Yahoo-Fehler HTTP ${res.status}`, res.status);
  return res.json();
}

const raw = (v) => {
  const x = v && typeof v === 'object' ? v.raw : v;
  return x === undefined || x === '' || (typeof x === 'number' && !Number.isFinite(x)) ? null : x;
};
const round = (v, digits = 2) => (typeof v === 'number' ? Math.round(v * 10 ** digits) / 10 ** digits : null);

// Schritt A: ISIN -> Yahoo-Symbol
async function resolveSymbol(isin) {
  const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=1&newsCount=0`;
  const data = await yahooGet(url);
  const q = data?.quotes?.[0];
  if (!q?.symbol) return null;
  return {
    symbol: q.symbol,
    name: q.longname || q.shortname || null,
    quoteType: q.quoteType || null,
  };
}

// Schritt B1: quoteSummary
async function fetchSummary(symbol) {
  const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(
    symbol
  )}?modules=summaryDetail,defaultKeyStatistics,price,financialData`;
  const data = await yahooGet(url, true);
  const r = data?.quoteSummary?.result?.[0];
  if (!r) throw new YahooError('Keine Daten in quoteSummary', 404);
  const sd = r.summaryDetail || {};
  const ks = r.defaultKeyStatistics || {};
  const pr = r.price || {};
  const fd = r.financialData || {};
  // Aktien: dividendYield; Fonds/ETFs: häufig yield (summaryDetail oder defaultKeyStatistics)
  const yieldFraction = raw(sd.dividendYield) ?? raw(sd.yield) ?? raw(ks.yield) ?? raw(sd.trailingAnnualDividendYield);
  return {
    name: pr.longName || pr.shortName || null,
    quoteType: pr.quoteType || null,
    currency: pr.currency || sd.currency || null,
    currentPrice: raw(pr.regularMarketPrice) ?? raw(fd.currentPrice),
    trailingPE: raw(sd.trailingPE),
    forwardPE: raw(sd.forwardPE) ?? raw(ks.forwardPE),
    dividendYield: yieldFraction !== null ? round(yieldFraction * 100) : null,
    trailingAnnualDividendRate: raw(sd.trailingAnnualDividendRate),
    marketCap: raw(sd.marketCap) ?? raw(pr.marketCap),
    fiftyTwoWeekHigh: raw(sd.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: raw(sd.fiftyTwoWeekLow),
    targetMeanPrice: raw(fd.targetMeanPrice),
    recommendationKey: fd.recommendationKey && fd.recommendationKey !== 'none' ? fd.recommendationKey : null,
  };
}

// Schritt B2 (Fallback): v7 quote
async function fetchQuoteFallback(symbol) {
  const url = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}`;
  const data = await yahooGet(url, true);
  const q = data?.quoteResponse?.result?.[0];
  if (!q) throw new YahooError('Keine Daten in v7/quote', 404);
  // v7 liefert dividendYield bereits in Prozent
  const yieldPct = raw(q.dividendYield) ?? (raw(q.trailingAnnualDividendYield) !== null ? raw(q.trailingAnnualDividendYield) * 100 : null);
  return {
    name: q.longName || q.shortName || null,
    quoteType: q.quoteType || null,
    currency: q.currency || null,
    currentPrice: raw(q.regularMarketPrice),
    trailingPE: raw(q.trailingPE),
    forwardPE: raw(q.forwardPE),
    dividendYield: round(yieldPct),
    trailingAnnualDividendRate: raw(q.trailingAnnualDividendRate),
    marketCap: raw(q.marketCap),
    fiftyTwoWeekHigh: raw(q.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: raw(q.fiftyTwoWeekLow),
    targetMeanPrice: raw(q.targetMeanPrice),
    recommendationKey: null,
  };
}

const emptyResult = (isin) => ({
  isin,
  status: 'ok',
  symbol: null,
  name: null,
  quoteType: null,
  currency: null,
  currentPrice: null,
  trailingPE: null,
  forwardPE: null,
  dividendYield: null,
  trailingAnnualDividendRate: null,
  marketCap: null,
  fiftyTwoWeekHigh: null,
  fiftyTwoWeekLow: null,
  targetMeanPrice: null,
  recommendationKey: null,
});

// Details zu einem bereits aufgelösten Symbol (ohne erneute Suche)
async function fetchDetailsFor(item) {
  let details;
  try {
    details = await fetchSummary(item.symbol);
  } catch (err) {
    if (err.status === 429) throw err;
    details = await fetchQuoteFallback(item.symbol);
  }
  if (details.dividendYield === null && typeof details.currentPrice === 'number' && details.currentPrice > 0) {
    try {
      const sum = await fetchTrailingDividends(item.symbol);
      if (sum !== null) {
        details.dividendYield = round((sum / details.currentPrice) * 100);
        if (details.trailingAnnualDividendRate === null) details.trailingAnnualDividendRate = round(sum, 4);
      }
    } catch {
      // Fallback ist optional, Fehler hier lassen den Wert einfach leer
    }
  }

  return {
    ...emptyResult(item.isin),
    symbol: item.symbol,
    ...details,
    name: details.name || item.name || null,
    quoteType: details.quoteType || item.quoteType || null,
  };
}

// Nur Schritt A: ISIN -> Symbol, Name, Typ (EQUITY / ETF / ...)
async function resolveOne(isin) {
  const r = await resolveSymbol(isin);
  return r ? { isin, status: 'ok', ...r } : { isin, status: 'not_found' };
}

// Beide Schritte (Kompatibilitätsmodus)
// Fallback: Yahoo liefert für viele UCITS-ETFs/Fonds keine Rendite, aber die einzelnen Ausschüttungen.
// Summe der Ausschüttungen der letzten 12 Monate (in der Handelswährung des Symbols)
async function fetchTrailingDividends(symbol) {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1mo&events=div`;
  const data = await yahooGet(url);
  const divs = data?.chart?.result?.[0]?.events?.dividends;
  if (!divs) return null;
  const cutoff = Date.now() / 1000 - 366 * 86400;
  const sum = Object.values(divs)
    .filter((d) => typeof d?.amount === 'number' && d.date >= cutoff)
    .reduce((acc, d) => acc + d.amount, 0);
  return sum > 0 ? sum : null;
}

async function fetchOne(isin) {
  const r = await resolveSymbol(isin);
  if (!r) return { ...emptyResult(isin), status: 'not_found' };
  if (r.quoteType && !SUPPORTED_TYPES.includes(r.quoteType)) {
    return { ...emptyResult(isin), status: 'skipped', symbol: r.symbol, name: r.name, quoteType: r.quoteType };
  }
  return fetchDetailsFor({ isin, ...r });
}

// Verarbeitet eine Liste in kleinen parallelen Gruppen; einzelne Fehler brechen nichts ab
async function runChunked(list, worker, idOf) {
  const results = [];
  let rateLimited = false;
  for (let i = 0; i < list.length; i += CHUNK_SIZE) {
    const chunk = list.slice(i, i + CHUNK_SIZE);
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

const cleanIsins = (input) =>
  [...new Set(input.map((i) => String(i).trim().toUpperCase()))].filter((i) => ISIN_RE.test(i));

const SYMBOL_RE = /^[A-Za-z0-9.\-=^]{1,24}$/;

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
      .filter((it) => ISIN_RE.test(it.isin) && SYMBOL_RE.test(it.symbol) && (!it.quoteType || SUPPORTED_TYPES.includes(it.quoteType)));
    if (list.length === 0) return res.status(400).json({ error: 'Keine gültigen Werte im Request.' });
    worker = fetchDetailsFor;
    idOf = (it) => it.isin;
  } else {
    const input = Array.isArray(body?.isins) ? body.isins : null;
    if (!input || input.length === 0) return res.status(400).json({ error: 'Es wurden keine ISINs übermittelt.' });
    list = cleanIsins(input);
    if (list.length === 0) return res.status(400).json({ error: 'Keine gültigen ISINs im Request.' });
    worker = mode === 'resolve' ? resolveOne : fetchOne;
  }

  if (list.length > MAX_ISINS) {
    return res.status(400).json({ error: `Zu viele Werte in einer Anfrage (maximal ${MAX_ISINS}).` });
  }

  const { results, rateLimited } = await runChunked(list, worker, idOf);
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
