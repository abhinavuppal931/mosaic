// The citation checker: fact ids against the pack, quotes against each seat's brain.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FIXTURES } from './helpers/fake-fetch.mjs';
import { checkSession, checkQuotedValue, norm } from '../../scripts/lib/citations.mjs';
import { loadRoster, seatResolver } from '../../scripts/lib/roster.mjs';

const roster = loadRoster(path.join(FIXTURES, 'roster.json'));
const resolve = seatResolver(roster);
const BRAINS = path.join(FIXTURES, 'brains');
const SESSION = path.join(FIXTURES, 'session-msft');

function copySession() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-cite-'));
  for (const f of fs.readdirSync(SESSION)) fs.copyFileSync(path.join(SESSION, f), path.join(dir, f));
  return dir;
}
const run = (session, brainsDir = BRAINS) => checkSession({ session, brainsDir, roster, resolve });

describe('clean session', () => {
  test('passes: quotes verified per seat, fact ids exist', () => {
    const r = run(SESSION);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.stats.quotesVerified, 3);
    assert.equal(r.stats.factIdsUnknown, 0);
    assert.ok(r.stats.factCitations >= 15);
  });

  test('citing a fact the pack marks MISSING is a warning, not a pass for the claim', () => {
    const r = run(SESSION);
    assert.ok(r.warnings.some((w) => w.type === 'missing_fact_cited' && w.id === 'F006'));
  });
});

describe('failures', () => {
  test('the verdict is checked too: verdict.md and every string in verdict.json', () => {
    const r = run(SESSION);
    assert.equal(r.verdictChecked, true);
    assert.ok(r.files.includes('verdict.md') && r.files.includes('verdict.json'));
    const dir = copySession();
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'));
    v.why.push({ point: 'Debt is tiny [F777].', seat: 'buffett' });
    fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify(v));
    const bad = run(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.file === 'verdict.json' && e.id === 'F777'));
  });

  test('before the verdict exists the report says it was not checked', () => {
    const dir = copySession();
    fs.rmSync(path.join(dir, 'verdict.md'));
    fs.rmSync(path.join(dir, 'verdict.json'));
    assert.equal(run(dir).verdictChecked, false);
  });

  test('an unknown fact id fails', () => {
    const dir = copySession();
    fs.appendFileSync(path.join(dir, 'round-2.md'), '\n## Taleb\n\nSEAT: Taleb\nWHY:\n1. Leverage is 9x [F404].\n');
    const r = run(dir);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.type === 'unknown_fact' && e.id === 'F404'));
  });

  test('an invented quote fails, even when it is in another seat\'s brain', () => {
    const dir = copySession();
    const r1 = fs.readFileSync(path.join(dir, 'round-1.md'), 'utf8')
      // Burry now quotes Taleb's brain line: not his own brain, so unverified.
      .replace('"Fixture line three: the crowd is paying for growth the cash flows have not shown." (S003)', '"Fixture line two: never cross a river that is on average four feet deep." (S007)');
    fs.writeFileSync(path.join(dir, 'round-1.md'), r1);
    fs.appendFileSync(path.join(dir, 'verdict.md'), '\nAs he said, "an entirely invented line that no brain contains anywhere" (S099).\n');
    const r = run(dir);
    assert.equal(r.ok, false);
    const bad = r.errors.filter((e) => e.type === 'unverified_quote');
    assert.equal(bad.length, 2);
    assert.ok(bad.some((e) => e.seat === 'burry'));
    assert.ok(bad.some((e) => e.file === 'verdict.md'));
  });

  test('quoting the brief or an earlier round is allowed', () => {
    const dir = copySession();
    fs.appendFileSync(path.join(dir, 'round-3.md'), '\n## Burry\n\nSEAT: Burry\nAMENDMENT OR DISSENT: as I said, "Fixture line three: the crowd is paying for growth the cash flows have not shown." (S003)\n');
    const r = run(dir);
    assert.equal(r.ok, true);
  });

  test('without brains (not built yet) attributed quotes are unverified, and say why', () => {
    const r = run(SESSION, path.join(FIXTURES, 'no-brains-here'));
    assert.equal(r.ok, false);
    assert.ok(r.errors.every((e) => e.type !== 'unverified_quote' || /brain not available/.test(e.detail)));
  });

  test('no data pack: every fact id is unverifiable', () => {
    const dir = copySession();
    fs.rmSync(path.join(dir, 'data-pack.json'));
    const r = run(dir);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].type, 'no_pack');
  });

  test('a verified quote whose source id the brain does not list is flagged', () => {
    const dir = copySession();
    const r1 = fs.readFileSync(path.join(dir, 'round-1.md'), 'utf8').replace('price." (S001)', 'price." (S777)');
    fs.writeFileSync(path.join(dir, 'round-1.md'), r1);
    const r = run(dir);
    assert.ok(r.warnings.some((w) => w.type === 'source_id_unknown' && w.id === 'S777'));
  });

  test('numbers in a WHY point without a fact id are flagged softly', () => {
    const dir = copySession();
    fs.appendFileSync(path.join(dir, 'round-1.md'), '\n## Marks\n\nSEAT: Marks\nSTANCE: Yes\nOPTION SCORES: A 5/10\nWHY:\n1. Spreads are 3.2% and tight.\n2. Rates near 5% [F001] matter.\n');
    const r = run(dir);
    assert.equal(r.ok, true);
    assert.equal(r.warnings.filter((w) => w.type === 'uncited_number').length, 1);
  });
});

describe('quoted values must match the fact they cite', () => {
  test('the clean session quotes its facts correctly, and the check ran', () => {
    const r = run(SESSION);
    assert.ok(r.stats.valuesChecked >= 3, `values checked: ${r.stats.valuesChecked}`);
    assert.equal(r.stats.valueMismatches, 0);
  });

  test('a date one day off fails (the AVGO verdict said around 2026-12-09 for a 2026-12-10 fact)', () => {
    const dir = copySession();
    // F008 (next report expected) is 2027-01-27 in the fixture pack.
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'));
    v.recheck.triggers = ['Next 10-Q, expected around 2027-01-26 [F008]'];
    fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify(v));
    fs.appendFileSync(path.join(dir, 'verdict.md'), '\nThe next report lands on 26 January 2027 [F008].\n');
    const r = run(dir);
    assert.equal(r.ok, false);
    const bad = r.errors.filter((e) => e.type === 'value_mismatch');
    assert.equal(bad.length, 2);
    assert.ok(bad.some((e) => e.file === 'verdict.json' && e.quote === '2027-01-26' && /F008 is 2027-01-27/.test(e.detail)));
    assert.ok(bad.some((e) => e.file === 'verdict.md' && e.quote === '26 January 2027'));
  });

  test('a number outside the precision it is written to fails; rounding and hedges pass', () => {
    const dir = copySession();
    // F007 gross margin 0.677, F002 ROIC 0.297, F001 price 517.99.
    fs.appendFileSync(path.join(dir, 'verdict.md'), '\nGross margin is 72% [F007]. Price is $517.99 [F001]. Gross margin of 67.7% [F007]. ROIC about 30% [F002].\n');
    const r = run(dir);
    const bad = r.errors.filter((e) => e.type === 'value_mismatch');
    assert.equal(bad.length, 1, JSON.stringify(bad));
    assert.equal(bad[0].quote, '72%');
    assert.match(bad[0].detail, /F007 \(Gross margin\) is 67\.7%/);
  });

  test('thresholds, parameters and periods next to a fact id are not read as its value', () => {
    for (const [text, f] of [
      ['Kill it if gross margin falls below 65% ', { id: 'F007', value: 0.677, unit: 'ratio', label: 'Gross margin' }],
      ['Implied FCF growth at 9% ', { id: 'F108', value: 0.21, unit: 'ratio', label: 'Implied growth at a 9% discount rate' }],
      ['Re-check before 2027-01-29 ', { id: 'F008', value: '2027-01-27', unit: 'date', label: 'Next report' }],
      ['Revenue in 2025 ', { id: 'F010', value: 3.3e11, unit: 'USD', label: 'Revenue' }],
      ['Weighted 25/50/25 ', { id: 'F104', value: 182.7, unit: 'USD/share', label: 'DCF bear' }],
    ]) assert.equal(checkQuotedValue(text, [f]), null, text);
  });

  test('side-by-side brackets are one citation', () => {
    const facts = [{ id: 'F104', value: 182.73, unit: 'USD/share', label: 'DCF bear' }, { id: 'F105', value: 316.9, unit: 'USD/share', label: 'DCF base' }];
    assert.equal(checkQuotedValue('bear 182.73 ', facts).ok, true);
    const dir = copySession();
    fs.appendFileSync(path.join(dir, 'verdict.md'), '\nReturns on capital of 29.7% [F001] [F002].\n');
    assert.equal(run(dir).errors.filter((e) => e.type === 'value_mismatch').length, 0);
  });
});

test('normalization ignores case, curly quotes and punctuation', () => {
  assert.equal(norm('“It’s  Fine,” he said!'), "it's fine he said");
});
