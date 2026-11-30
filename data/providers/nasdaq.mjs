// Nasdaq.com's own data API (api.nasdaq.com): analyst EPS forecasts and price targets,
// institutional holders, and short interest. No key. Unofficial and best effort: the API is
// built for nasdaq.com's pages, has no published terms or limits, and may change or block
// without notice. It answers only a browser User-Agent with an Accept: application/json header.
// Every result is labelled with source "nasdaq" and an "unofficial endpoint" note.
import { ProviderError, result } from '../lib/contract.mjs';

const BASE = 'https://api.nasdaq.com/api';
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  accept: 'application/json, text/plain, */*',
};
const NOTE = 'unofficial endpoint, best effort';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "4,232,270,007" or "$150,768,799" to a number; "88.66%" to 0.8866; anything else to null. */
export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s === 'N/A' || s === '--') return null;
  const pct = s.endsWith('%');
  const x = Number(s.replace(/[$,%\s]/g, ''));
  if (!Number.isFinite(x)) return null;
  return pct ? Number((x / 100).toPrecision(12)) : x;
}

/** "11/13/2026" to "2026-11-13". */
export function usDate(v) {
  const m = String(v || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/** "Oct 2027" to the last day of that month, "2027-10-31". */
export function monthEnd(label) {
  const m = String(label || '').trim().match(/^([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (!m) return null;
  const mi = MONTHS.indexOf(m[1].toLowerCase());
  if (mi < 0) return null;
  return new Date(Date.UTC(Number(m[2]), mi + 1, 0)).toISOString().slice(0, 10);
}

async function get(path, ctx) {
  const body = await ctx.http.getJson(`${BASE}${path}`, { headers: HEADERS, allow404: true });
  if (!body) return null;
  if (body.data === null || body.data === undefined) {
    // An unknown symbol answers 200 with data null and a status code inside the body.
    const code = body.status?.rCode;
    if (code && code !== 200 && code !== 400) throw new ProviderError(`nasdaq: status ${code} in the response body`, { kind: 'http', provider: 'nasdaq' });
    return null;
  }
  return body.data;
}

/** Pure: the earnings-forecast and targetprice payloads to the estimates shape. */
export function parseEstimates(forecast, targets, today) {
  const out = {};
  const years = (forecast?.yearlyForecast?.rows || []).map((r) => ({ ...r, end: monthEnd(r.fiscalEnd) })).filter((r) => r.end);
  const nextFY = years.find((r) => r.end >= today) || null;
  if (nextFY) {
    out.fiscalPeriodEnd = nextFY.end;
    out.fiscalYearLabel = `fiscal year ending ${nextFY.fiscalEnd}`;
    out.epsNextFY = num(nextFY.consensusEPSForecast);
    out.epsNextFYHigh = num(nextFY.highEPSForecast);
    out.epsNextFYLow = num(nextFY.lowEPSForecast);
    out.analystsEps = num(nextFY.noOfEstimates);
  }
  // Nasdaq lists the next quarter to be reported first, even when it has already ended.
  const q = (forecast?.quarterlyForecast?.rows || []).find((r) => monthEnd(r.fiscalEnd) && num(r.consensusEPSForecast) !== null);
  if (q) {
    out.epsNextQ = num(q.consensusEPSForecast);
    out.nextQuarterLabel = `fiscal quarter ending ${q.fiscalEnd}`;
    out.nextQuarterEnd = monthEnd(q.fiscalEnd);
  }
  const c = targets?.consensusOverview;
  if (c && num(c.priceTarget) !== null) {
    out.priceTargetMean = num(c.priceTarget);
    out.priceTargetLow = num(c.lowPriceTarget);
    out.priceTargetHigh = num(c.highPriceTarget);
    out.ratings = { buy: num(c.buy) ?? 0, hold: num(c.hold) ?? 0, sell: num(c.sell) ?? 0 };
  }
  return Object.keys(out).length ? out : null;
}

/** Pure: the institutional-holdings payload to the holdings shape. */
export function parseHoldings(data) {
  const rows = data?.holdingsTransactions?.table?.rows || [];
  const holdings = rows
    .filter((r) => r?.ownerName)
    .map((r) => ({
      name: String(r.ownerName).trim(),
      shares: num(r.sharesHeld),
      value: num(r.marketValue) === null ? null : num(r.marketValue) * 1000, // reported in thousands
      changeShares: num(r.sharesChange),
      date: usDate(r.date),
    }));
  if (!holdings.length) return null;
  const sum = data.ownershipSummary || {};
  return {
    holdings,
    institutionalOwnership: num(sum.SharesOutstandingPCT?.value),
    holderCount: num(data.holdingsTransactions?.totalRecords),
    asOf: holdings.map((h) => h.date).filter(Boolean).sort().pop() || null,
  };
}

/** Pure: the short-interest payload to the shortInterest shape (latest settlement first). */
export function parseShortInterest(data) {
  const rows = (data?.shortInterestTable?.rows || [])
    .map((r) => ({ settlementDate: usDate(r.settlementDate), shares: num(r.interest), avgDailyVolume: num(r.avgDailyShareVolume), daysToCover: num(r.daysToCover) }))
    .filter((r) => r.settlementDate && r.shares !== null)
    .sort((a, b) => b.settlementDate.localeCompare(a.settlementDate));
  if (!rows.length) return null;
  return { ...rows[0], previous: rows[1] || null };
}

export default {
  id: 'nasdaq',
  name: 'Nasdaq.com data API (unofficial, best effort)',
  needsKey: false,
  keyEnv: null,
  capabilities: ['estimates', 'holdings', 'shortInterest'],
  cacheable: true,

  async getEstimates(symbol, _o, ctx) {
    const s = encodeURIComponent(symbol);
    let forecast = null;
    let targets = null;
    let firstErr = null;
    try {
      forecast = await get(`/analyst/${s}/earnings-forecast`, ctx);
    } catch (e) {
      firstErr = e;
    }
    try {
      targets = await get(`/analyst/${s}/targetprice`, ctx);
    } catch (e) {
      firstErr = firstErr || e;
    }
    if (firstErr && !forecast && !targets) throw firstErr;
    const today = new Date(ctx.now()).toISOString().slice(0, 10);
    const data = parseEstimates(forecast, targets, today);
    if (!data) return result(null, { source: 'nasdaq', note: 'no forecast or price target for this symbol' });
    const gaps = [!forecast ? 'EPS forecast unavailable' : null, !targets ? 'price targets unavailable' : null, 'no revenue consensus'].filter(Boolean);
    return result(data, { source: 'nasdaq', asOf: today, note: `${NOTE}; consensus EPS and analyst price targets as Nasdaq lists them; ${gaps.join('; ')}` });
  },

  async getHoldings(symbol, { managerCik } = {}, ctx) {
    // A manager's own 13F book is EDGAR's job; this endpoint lists the holders of one ticker.
    if (managerCik) return result(null, { source: 'nasdaq' });
    const data = parseHoldings(await get(`/company/${encodeURIComponent(symbol)}/institutional-holdings?limit=10`, ctx));
    if (!data) return result(null, { source: 'nasdaq' });
    return result(data, { source: 'nasdaq', asOf: data.asOf, note: `${NOTE}; largest institutional holders from 13F filings, as Nasdaq lists them` });
  },

  async getShortInterest(symbol, _o, ctx) {
    const data = parseShortInterest(await get(`/quote/${encodeURIComponent(symbol)}/short-interest?assetClass=stocks`, ctx));
    if (!data) return result(null, { source: 'nasdaq' });
    return result(data, { source: 'nasdaq', asOf: data.settlementDate, note: `${NOTE}; exchange-reported short interest at the settlement date` });
  },
};
