// The keyless fallbacks: Nasdaq (estimates, holders, short interest), the Yahoo and Google News
// RSS feeds, and FRED's graph download. Recorded fixtures only; no network.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeRouter, NOW } from './helpers/setup.mjs';
import { fixture, blockNetwork } from './helpers/fake-fetch.mjs';
import { checkProvider } from '../../data/lib/contract-test.mjs';
import { SHAPES } from '../../data/lib/contract.mjs';
import { loadConfig } from '../../data/lib/config.mjs';
import { BUILT_IN } from '../../data/providers/index.mjs';
import { num, usDate, monthEnd, parseEstimates } from '../../data/providers/nasdaq.mjs';
import { parseRss, decode, searchName, mergeFeeds } from '../../data/providers/news-rss.mjs';
import { parseFredCsv } from '../../data/providers/fred-csv.mjs';
import { clearSecrets } from '../../data/lib/redact.mjs';

before(() => {
  blockNetwork();
  clearSecrets();
});

const only = (id) => ({ chain: [id] });
const AVGO_DAY = Date.parse('2026-11-30T12:00:00Z');
const NASDAQ_AVGO = [
  { match: /analyst\/AVGO\/earnings-forecast/, file: 'nasdaq-earnings-forecast-avgo.json' },
  { match: /analyst\/AVGO\/targetprice/, file: 'nasdaq-targetprice-avgo.json' },
  { match: /company\/AVGO\/institutional-holdings/, file: 'nasdaq-institutional-holdings-avgo.json' },
  { match: /quote\/AVGO\/short-interest/, file: 'nasdaq-short-interest-avgo.json' },
];
const RSS_AVGO = [
  { match: /feeds\.finance\.yahoo\.com\/rss\/2\.0\/headline\?s=AVGO/, file: 'yahoo-rss-avgo.xml' },
  { match: /news\.google\.com\/rss\/search\?q=Broadcom\+AVGO&/, file: 'google-news-avgo.xml' },
];

describe('chains: keyed providers first, keyless ones as the fallback', () => {
  const config = loadConfig({});
  const keyed = new Set(BUILT_IN.filter((a) => a.needsKey).map((a) => a.id));
  for (const [cap, fallback] of [['news', 'news-rss'], ['estimates', 'nasdaq'], ['macroSeries', 'fred-csv']]) {
    test(`${cap}: ${fallback} comes after every keyed provider`, () => {
      const chain = config.chains[cap];
      const at = chain.indexOf(fallback);
      assert.ok(at >= 0, `${fallback} is in the ${cap} chain`);
      chain.filter((id) => keyed.has(id)).forEach((id) => assert.ok(chain.indexOf(id) < at, `${id} before ${fallback}`));
    });
  }
  test('holders and short interest have a keyless source', () => {
    assert.deepEqual(config.chains.shortInterest, ['nasdaq']);
    assert.equal(config.chains.holdings[0], 'nasdaq');
  });
  test('every new provider says it is unofficial or best effort in its name', () => {
    for (const id of ['nasdaq', 'news-rss', 'fred-csv']) {
      const a = BUILT_IN.find((x) => x.id === id);
      assert.equal(a.needsKey, false);
      assert.match(a.name, /unofficial|best effort/i, id);
    }
  });
});

describe('nasdaq', () => {
  test('helpers: numbers with commas, dollars and percents; US dates; month ends', () => {
    assert.equal(num('4,232,270,007'), 4232270007);
    assert.equal(num('$150,768,799'), 150768799);
    assert.equal(num('88.66%'), 0.8866);
    assert.equal(num('N/A'), null);
    assert.equal(usDate('9/30/2026'), '2026-09-30');
    assert.equal(monthEnd('Oct 2027'), '2027-10-31');
    assert.equal(monthEnd('Feb 2028'), '2028-02-29');
    assert.equal(monthEnd('later'), null);
  });

  test('estimates: next fiscal year EPS, next quarter, price targets and ratings, labelled unofficial', async () => {
    const { router, fetchImpl } = await makeRouter({ routes: NASDAQ_AVGO, now: () => AVGO_DAY });
    const r = await router.get('estimates', 'AVGO', {}, only('nasdaq'));
    const raw = JSON.parse(fixture('nasdaq-earnings-forecast-avgo.json')).data;
    const fy27 = raw.yearlyForecast.rows.find((x) => x.fiscalEnd === 'Oct 2027');
    assert.equal(r.meta.status, 'ok');
    assert.equal(r.meta.source, 'nasdaq');
    assert.match(r.meta.note, /unofficial endpoint, best effort/);
    assert.match(r.meta.note, /no revenue consensus/);
    // The fiscal year ending Oct 2026 has passed by 2026-11-30, so "next" is the one ending Oct 2027.
    assert.equal(r.data.epsNextFY, fy27.consensusEPSForecast);
    assert.equal(r.data.fiscalPeriodEnd, '2027-10-31');
    assert.equal(r.data.fiscalYearLabel, 'fiscal year ending Oct 2027');
    // The next quarter to report is listed first even though it ended in October.
    assert.equal(r.data.epsNextQ, raw.quarterlyForecast.rows[0].consensusEPSForecast);
    assert.equal(r.data.nextQuarterLabel, 'fiscal quarter ending Oct 2026');
    const t = JSON.parse(fixture('nasdaq-targetprice-avgo.json')).data.consensusOverview;
    assert.equal(r.data.priceTargetMean, t.priceTarget);
    assert.deepEqual(r.data.ratings, { buy: t.buy, hold: t.hold, sell: t.sell });
    assert.deepEqual(SHAPES.estimates(r.data), []);
    const h = fetchImpl.calls[0].init.headers;
    assert.match(h['user-agent'], /^Mozilla\/5\.0 \(Macintosh/, 'Nasdaq answers only a browser User-Agent');
    assert.match(h.accept, /application\/json/);
  });

  test('estimates: one endpoint down still answers, and says what is missing', async () => {
    const { router } = await makeRouter({ routes: [{ match: /targetprice/, status: 503, body: 'down' }, ...NASDAQ_AVGO], now: () => AVGO_DAY });
    const r = await router.get('estimates', 'AVGO', {}, only('nasdaq'));
    assert.equal(typeof r.data.epsNextFY, 'number');
    assert.equal(r.data.priceTargetMean, undefined);
    assert.match(r.meta.note, /price targets unavailable/);
  });

  test('holders: largest institutions with share counts and value in dollars', async () => {
    const { router } = await makeRouter({ routes: NASDAQ_AVGO, now: () => AVGO_DAY });
    const r = await router.get('holdings', 'AVGO', {}, only('nasdaq'));
    assert.equal(r.data.holdings[0].name, 'Vanguard Group Inc');
    assert.equal(r.data.holdings[0].shares, 482707302);
    assert.equal(r.data.holdings[0].value, 150768799000);
    assert.equal(r.data.institutionalOwnership, 0.8866);
    assert.equal(r.meta.asOf, '2026-09-30');
    assert.match(r.meta.note, /unofficial/);
    assert.deepEqual(SHAPES.holdings(r.data), []);
  });

  test('holders: a manager\'s own 13F book is left to EDGAR', async () => {
    const { router } = await makeRouter({ routes: NASDAQ_AVGO, now: () => AVGO_DAY });
    const r = await router.get('holdings', 'AVGO', { managerCik: '1067983' }, only('nasdaq'));
    assert.equal(r.data, null);
    assert.equal(r.attempts[0].status, 'empty');
  });

  test('short interest: latest settlement first, shares and days to cover', async () => {
    const { router } = await makeRouter({ routes: NASDAQ_AVGO, now: () => AVGO_DAY });
    const r = await router.get('shortInterest', 'AVGO', {}, only('nasdaq'));
    assert.equal(r.data.settlementDate, '2026-11-13');
    assert.equal(r.data.shares, 57820222);
    assert.equal(r.data.daysToCover, 1.8391);
    assert.equal(r.data.previous.settlementDate, '2026-10-30');
    assert.equal(r.meta.asOf, '2026-11-13');
    assert.deepEqual(SHAPES.shortInterest(r.data), []);
  });

  test('an unknown symbol is empty data; an outage is an error the router records', async () => {
    const unknown = await makeRouter({ routes: [{ match: /nasdaq/, file: 'nasdaq-unknown-symbol.json' }] });
    for (const cap of ['estimates', 'holdings', 'shortInterest']) {
      const r = await unknown.router.get(cap, 'ZZZZQX', {}, only('nasdaq'));
      assert.equal(r.attempts[0].status, 'empty', cap);
      assert.equal(r.meta.status, 'missing', cap);
    }
    const down = await makeRouter({ routes: [{ match: /nasdaq/, status: 503, body: 'upstream reset' }] });
    const e = await down.router.get('shortInterest', 'AVGO', {}, only('nasdaq'));
    assert.equal(e.meta.status, 'error');
    assert.equal(e.attempts[0].httpStatus, 503);
  });

  test('parseEstimates with no forward year left falls back to nothing, not a stale year', () => {
    assert.equal(parseEstimates({ yearlyForecast: { rows: [{ fiscalEnd: 'Oct 2020', consensusEPSForecast: 1 }] } }, null, '2026-11-30'), null);
  });

  test('passes the contract test', async () => {
    const { router } = await makeRouter({ routes: NASDAQ_AVGO, now: () => AVGO_DAY });
    const rep = await checkProvider(BUILT_IN.find((a) => a.id === 'nasdaq'), { router, symbol: 'AVGO' });
    assert.deepEqual(rep.problems, []);
    assert.deepEqual(rep.results.map((x) => [x.capability, x.result]), [['holdings', 'pass'], ['estimates', 'pass'], ['shortInterest', 'pass']]);
  });
});

describe('news-rss', () => {
  test('helpers: entities, company names for search, RSS parsing', () => {
    assert.equal(decode('Q3 &amp; Q4 &#8217;26 &lt;b&gt;'), 'Q3 & Q4 ’26 <b>');
    assert.equal(searchName('Broadcom Inc.'), 'Broadcom');
    assert.equal(searchName('MICROSOFT CORP'), 'MICROSOFT');
    const g = parseRss(fixture('google-news-avgo.xml'), 'Google News RSS');
    assert.equal(g.length, 12);
    assert.ok(g.every((i, k) => k === 0 || g[k - 1].time >= i.time), 'newest first');
    assert.ok(g.every((i) => !/ - Example Wire \d$/.test(i.title)), 'the " - Publisher" suffix is stripped');
    assert.match(g[0].source, /^Example Wire/);
    const y = parseRss(fixture('yahoo-rss-avgo.xml'), 'Yahoo Finance RSS');
    assert.equal(y.length, 8);
    assert.equal(y[0].source, 'Yahoo Finance');
    assert.equal(y[0].via, 'Yahoo Finance RSS');
  });

  test('merges both feeds so neither decides alone, newest first, with the company name in the search', async () => {
    const { router, fetchImpl } = await makeRouter({ routes: RSS_AVGO, now: () => AVGO_DAY });
    const r = await router.get('news', 'AVGO', { limit: 10, name: 'Broadcom Inc.' }, only('news-rss'));
    assert.equal(r.meta.status, 'ok');
    assert.equal(r.data.length, 10);
    const feeds = new Set(r.data.map((i) => i.feed));
    assert.deepEqual([...feeds].sort(), ['Google News RSS', 'Yahoo Finance RSS']);
    assert.equal(r.data.filter((i) => i.feed === 'Google News RSS').length, 5, 'each feed gets a fair share');
    assert.ok(r.data.every((i, k) => k === 0 || r.data[k - 1].time >= i.time));
    assert.match(r.meta.note, /unofficial feeds, best effort; headlines from Yahoo Finance RSS \(8\) and Google News RSS \(12\)/);
    assert.equal(r.meta.asOf, '2026-11-30');
    assert.deepEqual(SHAPES.news(r.data), []);
    assert.ok(fetchImpl.calls.some((c) => /q=Broadcom\+AVGO/.test(c.url)));
  });

  test('one feed down: the other answers and the note names the failure', async () => {
    const { router } = await makeRouter({ routes: [{ match: /feeds\.finance\.yahoo\.com/, status: 429, body: 'Too Many Requests' }, ...RSS_AVGO], now: () => AVGO_DAY });
    const r = await router.get('news', 'AVGO', { limit: 10, name: 'Broadcom Inc.' }, only('news-rss'));
    assert.equal(r.meta.status, 'ok');
    assert.ok(r.data.every((i) => i.feed === 'Google News RSS'));
    assert.match(r.meta.note, /not used: Yahoo Finance RSS: HTTP 429/);
    assert.doesNotMatch(r.meta.note, /https?:/, 'no request URLs in the note');
  });

  test('both feeds down is an error; nothing recent is empty', async () => {
    const down = await makeRouter({ routes: [{ match: /yahoo|google/, status: 503, body: 'down' }], now: () => AVGO_DAY });
    const e = await down.router.get('news', 'AVGO', { limit: 10 }, only('news-rss'));
    assert.equal(e.meta.status, 'error');
    const later = await makeRouter({ routes: [{ match: /feeds\.finance\.yahoo/, file: 'yahoo-rss-avgo.xml' }, { match: /news\.google/, file: 'google-news-avgo.xml' }], now: () => Date.parse('2027-06-01T00:00:00Z') });
    const old = await later.router.get('news', 'AVGO', { limit: 10 }, only('news-rss'));
    assert.equal(old.meta.status, 'missing');
  });

  test('without a company name the search falls back to the ticker', async () => {
    const { router, fetchImpl } = await makeRouter({ routes: [{ match: /feeds\.finance\.yahoo/, file: 'yahoo-rss-avgo.xml' }, { match: /news\.google/, file: 'google-news-avgo.xml' }], now: () => AVGO_DAY });
    await router.get('news', 'AVGO', { limit: 4 }, only('news-rss'));
    assert.ok(fetchImpl.calls.some((c) => /q=AVGO\+stock/.test(c.url)));
  });

  test('mergeFeeds drops repeated headlines', () => {
    const a = [{ time: '2026-11-30T01:00:00.000Z', title: 'Same story!' }];
    const b = [{ time: '2026-11-30T02:00:00.000Z', title: 'same story' }, { time: '2026-11-29T00:00:00.000Z', title: 'Other' }];
    assert.deepEqual(mergeFeeds([a, b], 10).map((i) => i.title), ['Same story!', 'Other']);
  });
});

describe('fred-csv', () => {
  test('parses the graph CSV and skips days with no value', () => {
    const obs = parseFredCsv(fixture('fred-csv-BAMLH0A0HYM2.csv'));
    assert.ok(obs.length > 400);
    assert.ok(obs.every((o) => /^\d{4}-\d{2}-\d{2}$/.test(o.date) && Number.isFinite(o.value)));
    assert.ok(!obs.some((o) => o.date === '2024-12-25'), 'holiday rows with no value are dropped');
    assert.equal(parseFredCsv('<html>blocked</html>'), null);
  });

  test('answers the high-yield spread with no key, with a plain client User-Agent, never cached', async () => {
    const { router, fetchImpl, adapters } = await makeRouter({ routes: [{ match: /fredgraph\.csv\?id=BAMLH0A0HYM2/, file: 'fred-csv-BAMLH0A0HYM2.csv' }] });
    const r = await router.get('macroSeries', 'hy_oas', { years: 2 });
    assert.equal(r.meta.source, 'fred-csv');
    assert.equal(r.meta.status, 'ok');
    assert.equal(r.data.id, 'BAMLH0A0HYM2');
    assert.deepEqual(r.attempts.map((a) => [a.provider, a.status]), [['fred', 'skipped'], ['fred-csv', 'ok']]);
    const ua = fetchImpl.calls[0].init.headers['user-agent'];
    assert.match(ua, /^Mosaic\//);
    assert.doesNotMatch(ua, /Chrome|Safari/, 'FRED resets browser User-Agents');
    assert.match(fetchImpl.calls[0].url, /cosd=\d{4}-\d{2}-\d{2}/);
    assert.equal(adapters.get('fred-csv').cacheable, false, 'FRED terms: no caching');
    assert.ok(NOW);
  });

  test('with a FRED key the keyed API answers first', async () => {
    const { router } = await makeRouter({ env: { FRED_API_KEY: 'k-test-123' }, routes: [{ match: /api\.stlouisfed\.org/, file: 'synthetic/fred-dgs10.json' }] });
    const r = await router.get('macroSeries', 'hy_oas', { years: 2 });
    assert.equal(r.meta.source, 'fred');
  });
});
