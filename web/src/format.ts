import type { RankingRowView } from "../../src/server/schemas.js";

const FLAG_BADGES: Record<string, string> = { phd: "PhD", citizenship: "Citizenship", clearance: "Clearance" };

/** The digest's badges (src/digest/build.ts), less the fit, which has its own column. */
export function badges(r: RankingRowView): string[] {
  const out: string[] = [];
  if (r.crossover || r.score?.crossover) out.push("Crossover");
  if (r.companySize === "startup") out.push("Startup");
  out.push(...r.flags.map((f) => FLAG_BADGES[f] ?? f));
  if (r.ats === "workday") out.push("Manual (Workday)");
  if (r.linkKind === "careers") out.push("Careers page");
  if (r.linkKind === "hn-post") out.push("No apply link");
  if (r.score && !r.hasDescription) out.push("Title only");
  if (r.sources.includes("manual")) out.push("Added by hand");
  return out;
}

export function formatPay(pay: { min: number; max: number }): string {
  const k = (n: number) => `$${Math.round(n / 1000)}K`;
  return pay.min === pay.max ? k(pay.min) : `${k(pay.min)}–${k(pay.max)}`;
}

/** The year is shown only when it isn't this year. */
export function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year });
}

export function statusLabel(status: string): string {
  return status.replace("_", " ");
}
