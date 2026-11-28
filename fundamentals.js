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
  const yieldFraction = raw(sd.dividendYield) ?? raw(sd.yield) ?? raw(sd.trailingAnnualDividendYield);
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

async function fetchOne(isin) {
  const base = {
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
  };

  const resolved = await resolveSymbol(isin);
  if (!resolved) return { ...base, status: 'not_found' };

  let details;
  try {
    details = await fetchSummary(resolved.symbol);
  } catch (err) {
    if (err.status === 429) throw err;
    details = await fetchQuoteFallback(resolved.symbol);
  }

  return {
    ...base,
    symbol: resolved.symbol,
    ...details,
    name: details.name || resolved.name,
    quoteType: details.quoteType || resolved.quoteType,
  };
}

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

  const input = Array.isArray(body?.isins) ? body.isins : null;
  if (!input || input.length === 0) {
    return res.status(400).json({ error: 'Es wurden keine ISINs übermittelt.' });
  }
  const isins = [...new Set(input.map((i) => String(i).trim().toUpperCase()))].filter((i) => ISIN_RE.test(i));
  if (isins.length === 0) {
    return res.status(400).json({ error: 'Keine gültigen ISINs im Request.' });
  }
  if (isins.length > MAX_ISINS) {
    return res.status(400).json({ error: `Zu viele ISINs (maximal ${MAX_ISINS} pro Anfrage).` });
  }

  const results = [];
  let rateLimited = false;

  for (let i = 0; i < isins.length; i += CHUNK_SIZE) {
    const chunk = isins.slice(i, i + CHUNK_SIZE);
    const settled = await Promise.allSettled(chunk.map(fetchOne));
    settled.forEach((s, idx) => {
      if (s.status === 'fulfilled') {
        results.push(s.value);
      } else {
        const limited = s.reason?.status === 429;
        if (limited) rateLimited = true;
        results.push({
          isin: chunk[idx],
          status: 'error',
          error: limited ? 'Yahoo-Rate-Limit' : s.reason?.message || 'Unbekannter Fehler',
        });
      }
    });
  }

  const okCount = results.filter((r) => r.status === 'ok').length;

  if (okCount === 0 && rateLimited) {
    return res.status(429).json({
      error: 'Yahoo Finance hat das Rate-Limit erreicht. Bitte warte einige Minuten und versuche es erneut.',
    });
  }
  if (okCount === 0 && results.every((r) => r.status === 'error')) {
    return res.status(502).json({
      error: `Yahoo Finance konnte nicht abgefragt werden (${results[0]?.error || 'unbekannter Fehler'}). Bitte versuche es später erneut.`,
    });
  }

  return res.status(200).json({
    fetchedAt: new Date().toISOString(),
    requested: isins.length,
    found: okCount,
    data: results,
  });
}
