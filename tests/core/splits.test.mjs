// Stock splits: share counts and per-share figures filed before a split are put on today's
// basis, so share-count change, book value per share and P/E history do not jump at the split.
// Fixture: a made-up company (SPLT) with a 10-for-1 split on 2024-07-15, where FY2016 to FY2021
// were last filed before the split and FY2022 on were restated (Broadcom's 2024 pattern).
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeRouter } from './helpers/setup.mjs';
import { fixture, blockNetwork } from './helpers/fake-fetch.mjs';
import { buildPack } from '../../data/packs/build.mjs';
import { splitAdjust } from '../../data/lib/splits.mjs';
import { chartSplits } from '../../data/providers/yahoo.mjs';
import { normalizeCompanyFacts } from '../../data/providers/sec-edgar.mjs';
import { clearSecrets } from '../../data/lib/redact.mjs';

before(() => {
  blockNetwork();
  clearSecrets();
});

const NOW = Date.parse('2026-11-17T12:00:00Z');
const SPLIT_TS = Date.parse('2024-07-15T13:30:00Z') / 1000;
const postEps = (y) => (2e9 * 1.2 ** (y - 2016)) / (4.0e9 * (1 + 0.01 * (y - 2016)));
const peAt = (y) => 15 + (y - 2016); // P/E at each fiscal year end: 15 in FY2016 up to 24 in FY2025

/** A Yahoo chart payload: split-adjusted daily closes (as Yahoo serves them) and the split event. */
function chart() {
  const ts = [];
  const close = [];
  for (let t = Date.parse('2015-11-02T00:00:00Z'); t <= NOW; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const iso = d.toISOString().slice(0, 10);
    const fyYear = iso.slice(5) > '10-31' ? Number(iso.slice(0, 4)) + 1 : Number(iso.slice(0, 4));
    const px = fyYear > 2025 ? 22 * postEps(2025) : peAt(fyYear) * postEps(fyYear);
    ts.push(t / 1000 + 20 * 3600);
    close.push(Math.round(px * 1000) / 1000);
  }
  const last = close[close.length - 1];
  return {
    chart: {
      error: null,
      result: [{
        meta: { symbol: 'SPLT', currency: 'USD', regularMarketPrice: last, chartPreviousClose: last, regularMarketTime: ts[ts.length - 1], gmtoffset: 0, exchangeName: 'NMS' },
        timestamp: ts,
        events: { splits: { [SPLIT_TS]: { date: SPLIT_TS, numerator: 10, denominator: 1, splitRatio: '10:1' } } },
        indicators: { quote: [{ close }], adjclose: [{ adjclose: close }] },
      }],
    },
  };
}

const ROUTES = [
  { match: /sec\.gov\/files\/company_tickers\.json/, body: { 0: { cik_str: 999999, ticker: 'SPLT', title: 'Split Test Corp' } } },
  { match: /submissions\/CIK0000999999\.json/, body: { name: 'Split Test Corp', sicDescription: 'Semiconductors', fiscalYearEnd: '1031', filings: { recent: { form: [], accessionNumber: [], filingDate: [], reportDate: [], primaryDocument: [] } } } },
  { match: /companyfacts\/CIK0000999999\.json/, file: 'synthetic/sec-companyfacts-split.json' },
  { match: /chart\/SPLT/, body: chart() },
  { match: /api\.nasdaq\.com|news\.google\.com|feeds\.finance\.yahoo\.com/, status: 404, body: '' },
];

async function splitPack() {
  const { router, config, series } = await makeRouter({ routes: ROUTES, now: () => NOW, overrides: { pack: { historyYears: 10, benchmark: null, macroForTicker: [] } } });
  return buildPack({ kind: 'ticker', router, config, series, symbol: 'SPLT', now: () => NOW });
}

describe('split adjustment in a ticker pack (SPLT, 10-for-1 on 2024-07-15)', () => {
  let pack;
  const fact = (k) => pack.facts.find((f) => f.key === k);
  before(async () => {
    pack = await splitPack();
  });

  test('the fixture really mixes share bases: FY2021 was last filed before the split', () => {
    const d = normalizeCompanyFacts(JSON.parse(fixture('synthetic/sec-companyfacts-split.json')), { limit: 10 });
    const fy21 = d.periods.find((p) => p.periodEnd === '2021-10-31');
    const fy22 = d.periods.find((p) => p.periodEnd === '2022-10-31');
    assert.equal(fy21.income.dilutedShares, 420_000_000);
    assert.equal(fy22.income.dilutedShares, 4_240_000_000);
    assert.equal(fy21.filedAt.dilutedShares, '2023-12-15');
    assert.equal(fy22.filedAt.dilutedShares, '2024-12-15');
  });

  test('F074-style share count change compares the last five fiscal years on one basis', () => {
    const f = fact('diluted_shares_change_5y');
    // 4.36bn in FY2025 against 4.16bn (416m x 10) in FY2020: about +4.8%, not +948%.
    assert.ok(Math.abs(f.value - (4.36 / 4.16 - 1)) < 1e-9, String(f.value));
    assert.equal(f.label, 'Diluted share count change, last 5 fiscal years');
    assert.equal(f.period, '2020 to 2025', 'the window is the five years compared, not the whole history');
    assert.match(f.note, /Split adjusted/);
  });

  test('book value per share CAGR and EPS CAGR do not jump at the split', () => {
    const bv = fact('bvps_cagr');
    assert.ok(bv.value > 0 && bv.value < 0.15, `bvps_cagr ${bv.value}`);
    const eps = fact('eps_cagr_5y');
    assert.ok(eps.value > 0.15 && eps.value < 0.2, `eps_cagr_5y ${eps.value}`);
    assert.equal(eps.period, '2020 to 2025');
  });

  test('P/E against its own history uses split-adjusted EPS (F100)', () => {
    const med = fact('pe_median_own_history');
    assert.ok(med.value > 18 && med.value < 21, `median P/E ${med.value} should be about 19.5`);
    const pct = fact('pe_percentile_own_history');
    assert.ok(pct.value > 0.5 && pct.value < 0.9, `percentile ${pct.value}: today's P/E of about 22 sits in the upper middle, not at the top`);
  });

  test('the adjustment is recorded: warning, per-period factors and the split itself', () => {
    assert.ok(pack.warnings.some((w) => /Split adjusted/.test(w) && /2024-07-15/.test(w)));
    const fy21 = pack.series.annual.periods.find((p) => p.periodEnd === '2021-10-31');
    assert.deepEqual(fy21.splitAdjusted, { dilutedShares: 10, epsDiluted: 0.1 });
    assert.equal(fy21.income.dilutedShares, 4_200_000_000);
    const fy22 = pack.series.annual.periods.find((p) => p.periodEnd === '2022-10-31');
    assert.equal(fy22.splitAdjusted, undefined, 'restated years are left alone');
    assert.deepEqual(pack.series.price.splits.map((s) => [s.date, s.ratio]), [['2024-07-15', 10]]);
  });
});

describe('splitAdjust', () => {
  const period = (end, shares, eps, filed) => ({ periodEnd: end, income: { dilutedShares: shares, epsDiluted: eps }, balance: {}, cashflow: {}, ...(filed ? { filedAt: { dilutedShares: filed, epsDiluted: filed } } : {}) });
  const split = [{ date: '2024-07-15', ratio: 10 }];

  test('known filing dates: only values filed before the split move', () => {
    const r = splitAdjust({ periods: [period('2024-10-31', 4.3e9, 2, '2024-12-15'), period('2023-10-31', 4.2e8, 18, '2023-12-15')] }, split);
    assert.equal(r.periods[0].income.dilutedShares, 4.3e9);
    assert.equal(r.periods[1].income.dilutedShares, 4.2e9);
    assert.equal(r.periods[1].income.epsDiluted, 1.8);
  });

  test('a period before the split that a later filing restated stays as filed', () => {
    const r = splitAdjust({ periods: [period('2024-10-31', 4.3e9, 2, '2024-12-15'), period('2023-10-31', 4.2e9, 1.8, '2024-12-15')] }, split);
    assert.equal(r.periods[1].income.dilutedShares, 4.2e9);
    assert.equal(r.adjusted.length, 0);
  });

  test('vendor data with no filing dates: adjusted only when shares jump by about the ratio', () => {
    const jump = splitAdjust({ periods: [period('2024-10-31', 4.3e9, 2), period('2023-10-31', 4.2e8, 18)] }, split);
    assert.equal(jump.periods[1].income.dilutedShares, 4.2e9);
    const smooth = splitAdjust({ periods: [period('2024-10-31', 4.3e9, 2), period('2023-10-31', 4.2e9, 1.8)] }, split);
    assert.equal(smooth.periods[1].income.dilutedShares, 4.2e9);
    assert.equal(smooth.adjusted.length, 0);
  });

  test('two splits compound; no splits change nothing', () => {
    const r = splitAdjust({ periods: [period('2025-10-31', 8e9, 1, '2025-12-01'), period('2019-10-31', 2e8, 40, '2019-12-01')] }, [{ date: '2021-01-10', ratio: 4 }, ...split]);
    assert.equal(r.periods[1].income.dilutedShares, 8e9);
    assert.equal(r.periods[1].income.epsDiluted, 1);
    assert.equal(r.periods[1].splitAdjusted.dilutedShares, 40);
    assert.equal(splitAdjust({ periods: [period('2019-10-31', 2e8, 40)] }, []).adjusted.length, 0);
  });

  test('TTM EPS is dropped when a split falls inside the trailing window', () => {
    const r = splitAdjust({ periods: [period('2024-03-31', 4e8, 20, '2024-05-01')], ttm: { periodEnd: '2024-09-30', income: { epsDiluted: 9.7 } } }, split);
    assert.equal(r.ttm.income.epsDiluted, null);
    assert.equal(r.ttmEpsDropped, true);
  });

  test('chartSplits reads Yahoo split events as dated ratios', () => {
    const s = chartSplits({ meta: { gmtoffset: -14400 }, events: { splits: { [SPLIT_TS]: { date: SPLIT_TS, numerator: 10, denominator: 1, splitRatio: '10:1' } } } });
    assert.deepEqual(s, [{ date: '2024-07-15', ratio: 10, label: '10:1' }]);
    assert.deepEqual(chartSplits({ meta: {} }), []);
  });
});
