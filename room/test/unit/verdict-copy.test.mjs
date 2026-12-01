// The verdict copy fixes from the AVGO test council (ABH-359): one pre-mortem horizon, a bias
// check that names the direction and shows core's number, kill criteria in their own unit, and
// score bars that name the call the verdict makes.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSession } from '../../lib/session.js';
import { seatResolver } from '../../lib/seats.js';
import { buildModel, optShort, leanPull, criterionInPoints, premortemMonths, DEFAULT_CONFIG } from '../../lib/model.js';
import { monthYearAfter, monthsWord } from '../../lib/copy.js';

const EX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'examples');
const load = (name) => readSession(path.join(EX, name), { resolve: seatResolver() });

test('pre-mortem: dated twelve months after the council, the rule verdict.md is written by, not the decision horizon', () => {
  const s = load('2026-11-17-nvda-buy');
  assert.equal(s.council.horizon, '3 years');
  const m = buildModel(s);
  assert.match(m.verdict.premortem.intro, /^Imagine it is November 2027 and this lost money\./);
  assert.doesNotMatch(m.verdict.premortem.intro, /2029/);
  // The horizon comes from core's scoring config.
  const two = buildModel(load('2026-11-17-nvda-buy'), { cfg: { ...DEFAULT_CONFIG, premortem: { months: 24 } } });
  assert.match(two.verdict.premortem.intro, /^Imagine it is November 2028 /);
  assert.equal(premortemMonths({}), 12);
  assert.equal(monthYearAfter('2026-11-30', 12), 'November 2027');
  assert.equal(monthYearAfter('2026-11-30', 2), 'January 2027');
  assert.equal(monthsWord(12), 'twelve months');
  assert.equal(monthsWord(24), 'two years');
});

test('bias check: the number is core\'s lean pull, signed, and the word names the direction', () => {
  for (const name of ['2026-11-12-cost-sell', '2026-11-15-msft-size', '2026-11-17-nvda-buy']) {
    const s = load(name);
    const m = buildModel(s);
    const b = m.verdict.stats.bias;
    const core = s.scores.leanPull.value;
    assert.equal(leanPull(s, s.lean.option, s.council.options, s.council.weights), core, `${name}: Room and core agree`);
    assert.equal(b.pull, `${core > 0 ? '+' : core < 0 ? '-' : ''}${Math.abs(core).toFixed(1)}`, name);
    assert.equal(b.word, 'Held steady', `${name}: a pull of ${core} is under 0.5`);
    assert.ok(!/Large|Moderate|Small/.test(b.word));
    assert.deepEqual(m.problems, []);
  }
});

test('bias check: moving away from the lean says so, and never calls the investor biased', () => {
  const s = load('2026-11-17-nvda-buy');
  s.scores = { ...s.scores, leanPull: { ...s.scores.leanPull, value: -1.1 } };
  const m = buildModel(s);
  const b = m.verdict.stats.bias;
  assert.equal(b.word, 'Moved away');
  assert.equal(b.direction, 'away');
  assert.equal(b.pull, '-1.1');
  assert.match(b.note, /the room moved away from your lean: a pull of -1\.1 against the other choices\./);
  assert.doesNotMatch(`${b.word} ${b.note}`, /\bLarge\b|\bbias(ed)?\b/i);
  // The Room's own count of the same rule disagrees with this edited scores.json: flagged, not hidden.
  assert.ok(m.problems.some((p) => p.file === 'scores.json' && /lean pull is -1.1/.test(p.message)));
});

test('bias check: a pull toward the lean at the flag line is named as one the Chair flags', () => {
  const s = load('2026-11-17-nvda-buy');
  s.scores = { ...s.scores, leanPull: { ...s.scores.leanPull, value: 1.2 } };
  const b = buildModel(s).verdict.stats.bias;
  assert.equal(b.word, 'Moved toward');
  assert.match(b.note, /moved toward your lean: a pull of \+1\.2 .*large enough for the Chair to flag/);
});

test('kill criteria: a criterion written in points shows points, not percent', () => {
  const s = load('2026-11-17-nvda-buy');
  s.pack = { ...s.pack, facts: [...s.pack.facts, { id: 'F900', key: 'receivables_vs_revenue_growth', label: 'Receivables growth minus revenue growth, latest fiscal year', value: 0.123, unit: 'ratio', status: 'ok', source: 'mosaic', asOf: '2026-10-26' }] };
  s.verdict = { ...s.verdict, kill_criteria: [
    { id: 'K1', text: 'Receivables gap over revenue growth widens past 25 points', fact: 'receivables_vs_revenue_growth', op: '>', value: 0.25 },
    { id: 'K2', text: 'Receivables grow 25% faster than sales', fact: 'receivables_vs_revenue_growth', op: '>', value: 0.25 },
    ...s.verdict.kill_criteria,
  ] };
  const k = buildModel(s).verdict.kills;
  assert.equal(k[0].at, 'Over 25 points');
  assert.equal(k[0].now, '12.3 points');
  s.pack.facts.find((f) => f.id === 'F900').value = 0.3792;
  assert.equal(buildModel(s).verdict.kills[0].now, '37.9 points', 'points keep one decimal, like percent');
  assert.equal(k[1].at, 'Over 25%', 'a criterion written in percent keeps percent');
  assert.equal(k[2].at, 'Under 70%');
  assert.equal(criterionInPoints({ unit: 'points' }, { unit: 'ratio' }), true);
  assert.equal(criterionInPoints({ text: 'Margin below 65 points' }, { unit: 'x' }), false);
});

test('score card: a wait option keeps the verdict\'s own words unless it is called "Wait ..."', () => {
  assert.equal(optShort({ label: 'Add after the December report', kind: 'wait' }), 'add after the December report');
  assert.equal(optShort({ label: 'Wait for $150', kind: 'wait' }), 'wait');
  const s = load('2026-11-17-nvda-buy');
  s.council = { ...s.council, options: s.council.options.map((o) => (o.id === 'B' ? { ...o, label: 'Add after the December report', kind: 'wait' } : o)) };
  const m = buildModel(s);
  const bar = m.verdict.stats.council.bars.find((x) => x.rec);
  assert.equal(bar.label, 'Add after the December report');
  assert.ok(!m.verdict.stats.council.bars.some((x) => x.label === 'Wait' && x.rec));
});
