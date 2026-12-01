// Stock-split adjustment for share counts and per-share figures in annual financials.
//
// EDGAR keeps each value as filed. After a split, a company restates only the years its new
// filings show, so older years stay on the old share basis: Broadcom's 2024 10-for-1 split left
// FY2016 to FY2021 diluted shares ten times too small next to FY2022 on. Prices from Yahoo are
// already split adjusted, so P/E history and share-count trends break unless the filings are
// brought onto today's basis too.
//
// Rule, per split (date S, ratio r new shares per old share) and per value of a period that
// ended before S:
//   - when the value's filing date is known (EDGAR's per-field filedAt): adjust it if it was
//     filed before S (a later filing would have restated it);
//   - when it is not known (a vendor feed): adjust only if diluted shares jump across S by about
//     r, which shows the vendor did not adjust.
// Shares are multiplied by r; per-share values are divided by r. Pure: returns new objects.

import { isNum } from './metrics.mjs';

/** Fields on the share basis: [section, field, 'shares' | 'perShare']. */
export const SHARE_FIELDS = [
  ['income', 'dilutedShares', 'shares'],
  ['income', 'epsDiluted', 'perShare'],
  ['balance', 'sharesOutstanding', 'shares'],
];

/** True when diluted shares across the split jump by roughly the split ratio (closer to r than to 1). */
function vendorUnadjusted(periods, split) {
  const oldest = [...periods].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  const before = oldest.filter((p) => p.periodEnd < split.date && isNum(p.income?.dilutedShares)).pop();
  const after = oldest.find((p) => p.periodEnd >= split.date && isNum(p.income?.dilutedShares));
  if (!before || !after || before.income.dilutedShares <= 0) return false;
  const jump = Math.log(after.income.dilutedShares / before.income.dilutedShares);
  return Math.abs(jump - Math.log(split.ratio)) < Math.abs(jump);
}

/**
 * @param {{ periods: object[], ttm?: object|null }} fin   normalized financials (newest first)
 * @param {{ date: string, ratio: number }[]} splits
 * @returns {{ periods: object[], ttm: object|null, adjusted: { periodEnd: string, field: string, factor: number }[], ttmEpsDropped: boolean }}
 */
export function splitAdjust(fin, splits = []) {
  const periods = (fin?.periods || []).map((p) => ({ ...p, income: { ...p.income }, balance: { ...p.balance }, cashflow: { ...p.cashflow } }));
  const adjusted = [];
  const valid = (splits || []).filter((s) => s?.date && isNum(s.ratio) && s.ratio > 0 && s.ratio !== 1);
  for (const split of valid) {
    const vendorCheck = vendorUnadjusted(periods, split);
    for (const p of periods) {
      if (p.periodEnd >= split.date) continue;
      for (const [sec, field, kind] of SHARE_FIELDS) {
        const v = p[sec]?.[field];
        if (!isNum(v)) continue;
        const filed = p.filedAt?.[field];
        const stale = filed ? filed < split.date : vendorCheck;
        if (!stale) continue;
        p[sec][field] = kind === 'shares' ? v * split.ratio : v / split.ratio;
        const prev = adjusted.find((a) => a.periodEnd === p.periodEnd && a.field === field);
        if (prev) prev.factor = kind === 'shares' ? prev.factor * split.ratio : prev.factor / split.ratio;
        else adjusted.push({ periodEnd: p.periodEnd, field, factor: kind === 'shares' ? split.ratio : 1 / split.ratio });
      }
    }
  }
  // TTM EPS is FY + YTD - prior YTD. A split after the fiscal year ended can leave those parts on
  // different share bases, so drop it and let the (adjusted) fiscal-year EPS stand in.
  let ttm = fin?.ttm ? { ...fin.ttm, income: { ...fin.ttm.income } } : null;
  let ttmEpsDropped = false;
  const lastFy = periods[0]?.periodEnd;
  if (ttm && lastFy && isNum(ttm.income?.epsDiluted) && valid.some((s) => s.date > lastFy && s.date <= (ttm.periodEnd || ''))) {
    ttm.income.epsDiluted = null;
    ttmEpsDropped = true;
  }
  for (const p of periods) {
    const mine = adjusted.filter((a) => a.periodEnd === p.periodEnd);
    if (mine.length) p.splitAdjusted = Object.fromEntries(mine.map((a) => [a.field, a.factor]));
  }
  return { periods, ttm, adjusted, ttmEpsDropped };
}
