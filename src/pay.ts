import type { Pay } from "./types.js";

/** Hours, weeks, and months per year, for turning other pay periods into yearly pay. */
const PER_YEAR = { hour: 2080, day: 260, week: 52, month: 12, year: 1 } as const;
type Period = keyof typeof PER_YEAR;

// Anything outside this isn't a full-time base salary (a stipend, a funding round, a typo).
const MIN_YEARLY = 25_000;
const MAX_YEARLY = 1_000_000;

/** "$104K–$155K", or "$120K" for a single figure. */
export function formatPay(pay: Pay): string {
  const k = (n: number) => `$${Math.round(n / 1000)}K`;
  return pay.min === pay.max ? k(pay.min) : `${k(pay.min)}–${k(pay.max)}`;
}

/** A yearly range from a structured min/max and a period, if it's USD and plausible. */
export function structuredPay(min: number | null | undefined, max: number | null | undefined, period: string, currency: string | null | undefined): Pay | null {
  if (currency && currency.toUpperCase() !== "USD") return null;
  const p = periodOf(period);
  if (!p || (min == null && max == null)) return null;
  return plausible((min ?? max)! * PER_YEAR[p], (max ?? min)! * PER_YEAR[p]);
}

const AMOUNT = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s?([kK])?`;
const MONEY = new RegExp(
  String.raw`(?<!\b(?:CA|C|A|AU|NZ|HK|S)\s?)\$\s?${AMOUNT}(?:\s*(?:-|–|—|to)\s*(?:US)?\$?\s?${AMOUNT})?`,
  "g",
);
const SCALE_AFTER = /^\s*(?:\+\s*)?(?:m\b|b\b|mm\b|million|billion|bn\b)/i;
const FOREIGN_AFTER = /^\s*(?:CAD|AUD|GBP|EUR|NZD|SGD|HKD|MXN)\b/;
const PERIOD_AFTER = /^\s*\+?\s*(?:USD\s*)?(?:\/\s*|per\s+|an?\s+|each\s+)?(hours?|hr|hourly|days?|daily|weeks?|weekly|wk|months?|monthly|mo|years?|yr|annual(?:ly)?|annum)\b/i;
const PAY_WORDS = /\b(?:salary|salaries|compensation|comp|pay|paid|base|wage|ote|equity|range)\b/i;

/**
 * Best-effort base pay from free text: "$120,000 to $175,000", "$150K–$250K",
 * "$130-240K + equity", "$1,925 per week", "$45/hr". Converted to USD per
 * year. Ranges count anywhere; a single figure only next to a word like
 * "salary" or "equity", so perks ("$500 per month credit") don't. When a
 * posting lists several ranges (levels, metros), the first one wins.
 */
export function payFromText(text: string): Pay | null {
  for (const m of text.matchAll(MONEY)) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (SCALE_AFTER.test(after) || FOREIGN_AFTER.test(after)) continue;
    const isRange = m[3] !== undefined;
    let lo = amount(m[1]!, m[2]);
    let hi = isRange ? amount(m[3]!, m[4]) : lo;
    // "$130-240K": the K on the upper figure applies to both.
    if (isRange && m[4] && !m[2] && lo < 1000) lo *= 1000;
    // "$150K - 180K" written as "$150K - 180": the reverse.
    if (isRange && m[2] && !m[4] && hi < 1000) hi *= 1000;
    if (!isRange) {
      const near = text.slice(Math.max(0, m.index - 60), m.index) + after;
      if (!PAY_WORDS.test(near)) continue;
    }
    const period = periodOf(PERIOD_AFTER.exec(after)?.[1] ?? "") ?? guessPeriod(lo, Boolean(m[2] || m[4]));
    if (!period) continue;
    const pay = plausible(lo * PER_YEAR[period], hi * PER_YEAR[period]);
    if (pay) return pay;
  }
  return null;
}

function amount(digits: string, k: string | undefined): number {
  return Number(digits.replace(/,/g, "")) * (k ? 1000 : 1);
}

/** No stated period: thousands are yearly, double digits hourly; anything between is ambiguous. */
function guessPeriod(value: number, hasK: boolean): Period | null {
  if (hasK || value >= 20_000) return "year";
  if (value < 300) return "hour";
  return null;
}

function periodOf(word: string): Period | null {
  const w = word.toLowerCase();
  if (/hour|^hr$/.test(w)) return "hour";
  if (/day|daily/.test(w)) return "day";
  if (/week|^wk$/.test(w)) return "week";
  if (/month|^mo$/.test(w)) return "month";
  if (/year|annu|^yr$/.test(w)) return "year";
  return null;
}

function plausible(min: number, max: number): Pay | null {
  if (!(min > 0) || !(max >= min) || min < MIN_YEARLY || max > MAX_YEARLY) return null;
  return { min: Math.round(min), max: Math.round(max) };
}
