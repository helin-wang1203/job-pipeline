import { describe, expect, it } from "vitest";
import { formatPay, payFromText, structuredPay } from "../src/pay.js";

const k = (min: number, max = min) => ({ min: min * 1000, max: max * 1000 });

describe("pay from text", () => {
  // Real phrasings from postings in the database.
  it.each([
    ["The salary range (inclusive of bonus) for this position is between $192,000-$222,000, commensurate", k(192, 222)],
    ["Salary: $120,000 to $175,000 DOE", k(120, 175)],
    ["Level 1: $130,000.00 - $160,000.00 Level 2: $150,000.00 - $195,000.00", k(130, 160)],
    ["| ONSITE NYC | $130-240K+ (depending on role/level) + equity", k(130, 240)],
    ["| $150K - 180K a year 1099 for US", k(150, 180)],
    ["$135-$155k - https://enveritas.org/jobs", k(135, 155)],
    ["US$120,000 - US$150,000", k(120, 150)],
    ["| $3,500-$5,000 USD/month", k(42, 60)],
    ["Junior SWE ($300k + equity + bonus)", k(300)],
    ["Pay: $28 - $34 per hour", { min: 58_240, max: 70_720 }],
  ])("reads %s", (text, pay) => {
    expect(payFromText(text)).toEqual(pay);
  });

  it("converts a weekly salary and skips funding rounds before it", () => {
    const text = "Astranis has raised over $1.2 billion. The base salary for this position is $1,925 per week. $1,925 — $1,925 USD";
    expect(payFromText(text)).toEqual({ min: 100_100, max: 100_100 });
  });

  it.each([
    ["Having raised more than $125M in funding"],
    ["$218,420 — $273,360 CAD"],
    ["CA$120,000 - CA$150,000"],
    ["- $500 per month credit for waiving medical benefits - $800/month remote work stipend"],
    ["up to an additional $20,000 annually, once briefed"],
    ["Grow your career with $1500 USD annually for professional development"],
  ])("finds no pay in %s", (text) => {
    expect(payFromText(text)).toBeNull();
  });
});

describe("structured pay", () => {
  it("annualizes Ashby and Lever periods and refuses other currencies", () => {
    expect(structuredPay(110_000, 140_000, "per-year-salary", "USD")).toEqual(k(110, 140));
    expect(structuredPay(12_500, 12_500, "1 MONTH", "USD")).toEqual(k(150));
    expect(structuredPay(40, 50, "per-hour-wage", "USD")).toEqual({ min: 83_200, max: 104_000 });
    expect(structuredPay(100_000, 120_000, "1 YEAR", "CAD")).toBeNull();
  });

  it("formats a range or a single figure", () => {
    expect(formatPay(k(104, 155))).toBe("$104K–$155K");
    expect(formatPay(k(120))).toBe("$120K");
  });
});
