import type { FiltersConfig, Profile, TracksConfig } from "../config.js";
import { trackIds } from "../config.js";
import { FLAGS } from "../types.js";
import type { Evaluation, Flag, NormalizedPosting, PostingHints, Track } from "../types.js";
import { PatternSet, compilePattern } from "./patterns.js";

const DAY_MS = 24 * 60 * 60 * 1000;

type Classification = { track: Track | null; secondaryTrack: Track | null; crossover: boolean };

/** Rules compiled once from config, then applied to every posting. */
export class Evaluator {
  private readonly includeTitle: PatternSet;
  private readonly includeDescription: PatternSet;
  private readonly signalOptionalCompanies: PatternSet;
  private readonly excludeCompanies: PatternSet;
  private readonly excludeTitle: PatternSet;
  private readonly internshipTitle: PatternSet;
  private readonly usStateCode: RegExp;
  private readonly usLocation: PatternSet;
  private readonly nonUsLocation: PatternSet;
  private readonly experience: RegExp;
  private readonly flagSets: Record<Flag, PatternSet>;
  private readonly trackSets: Record<Track, PatternSet>;
  private readonly crossoverKeywords: PatternSet;
  private readonly trackIds: Track[];

  constructor(
    private readonly filters: FiltersConfig,
    private readonly tracks: TracksConfig,
    private readonly profile: Pick<Profile, "us_only">,
  ) {
    this.includeTitle = new PatternSet(filters.include.title);
    this.includeDescription = new PatternSet(filters.include.description);
    this.signalOptionalCompanies = new PatternSet(filters.include.not_required_for_companies);
    this.excludeCompanies = new PatternSet(filters.exclude.companies);
    this.excludeTitle = new PatternSet(filters.exclude.title);
    this.internshipTitle = new PatternSet(filters.internship.title);
    // Case-sensitive, unlike config patterns: "Austin, TX" but not "Remote, in Germany".
    this.usStateCode = new RegExp(`,\\s*(?:${filters.location.us_state_codes.join("|")})(?![A-Za-z])`);
    this.usLocation = new PatternSet(filters.location.us);
    this.nonUsLocation = new PatternSet(filters.location.non_us);
    this.experience = compilePattern(filters.exclude.experience.pattern, "g");
    this.flagSets = Object.fromEntries(FLAGS.map((f) => [f, new PatternSet(filters.flags[f])])) as Record<
      Flag,
      PatternSet
    >;
    this.trackIds = trackIds(tracks);
    this.trackSets = Object.fromEntries(this.trackIds.map((t) => [t, new PatternSet(tracks.tracks[t]!.title_keywords)]));
    this.crossoverKeywords = new PatternSet(tracks.crossover_keywords);
  }

  evaluate(posting: NormalizedPosting, hints: PostingHints = {}, now = new Date()): Evaluation {
    const { title, descriptionText } = posting;
    const fullText = `${title}\n${descriptionText}`;
    const { track, secondaryTrack, crossover } = this.classify(posting, hints);
    const flags = this.flags(fullText, hints);
    const result = (status: Evaluation["status"], reason: string | null): Evaluation => ({
      status,
      reason,
      track,
      secondaryTrack,
      crossover,
      flags,
      companySize: hints.size ?? null,
    });

    const company = this.excludedCompany(posting.company);
    if (company) return result("excluded", `company: ${company}`);

    const abroad = this.profile.us_only ? this.outsideUs(posting.location) : null;
    if (abroad) return result("excluded", `location: ${abroad}`);

    if (posting.postedAt && !this.filters.max_age_exempt_sources.includes(posting.source)) {
      const ageDays = (now.getTime() - new Date(posting.postedAt).getTime()) / DAY_MS;
      if (ageDays > this.filters.max_age_days) return result("excluded", `older than ${this.filters.max_age_days} days`);
    }
    if (!track) return result("excluded", "title matches no track");

    const internship = this.internshipTitle.firstMatch(title);
    if (internship || hints.internship) return result("internship", internship ? `title: ${internship}` : "source: internship");

    const senior = this.excludeTitle.firstMatch(title);
    if (senior) return result("excluded", `title: ${senior}`);

    const years = this.requiredYears(descriptionText);
    if (years !== null) return result("excluded", `requires ${years}+ years`);

    // Startups (and companies listed by name) rarely label roles "new grad"; for
    // them, an unlevelled role that passed the seniority and years checks above is enough.
    const signalOptional =
      hints.earlyCareer ||
      (hints.size && this.filters.include.not_required_for_sizes.includes(hints.size)) ||
      this.signalOptionalCompanies.firstMatch(posting.company);
    if (!signalOptional && !this.includeTitle.firstMatch(title) && !this.includeDescription.firstMatch(descriptionText)) {
      return result("excluded", "no early-career signal");
    }
    return result("included", null);
  }

  /** The exclude.companies pattern that matches this company name, or null. */
  excludedCompany(name: string): string | null {
    return this.excludeCompanies.firstMatch(name);
  }

  /**
   * The first non-US location when no location reads as US, else null.
   * Locations that are neither ("Remote", "Onsite") don't exclude on their own.
   */
  private outsideUs(locations: string[]): string | null {
    let abroad: string | null = null;
    for (const loc of locations) {
      if (this.usStateCode.test(loc) || this.usLocation.firstMatch(loc)) return null;
      if (!abroad && this.nonUsLocation.firstMatch(loc)) abroad = loc;
    }
    return abroad;
  }

  /** The largest years-of-experience requirement within [min_years, max_years], else null. */
  private requiredYears(text: string): number | null {
    const { min_years, max_years } = this.filters.exclude.experience;
    let max: number | null = null;
    for (const m of text.matchAll(this.experience)) {
      const n = Number(m[1]);
      if (n >= min_years && n <= max_years && (max === null || n > max)) max = n;
    }
    return max;
  }

  private flags(text: string, hints: PostingHints): Flag[] {
    const found = new Set<Flag>(hints.flags ?? []);
    for (const f of FLAGS) if (this.flagSets[f].firstMatch(text)) found.add(f);
    return FLAGS.filter((f) => found.has(f));
  }

  private classify(posting: NormalizedPosting, hints: PostingHints): Classification {
    const trusted = hints.trustedTracks ?? [];
    const tieBreak = [...trusted, ...(hints.tracks ?? []), ...this.trackIds];
    const scored = this.trackIds.map((t) => ({
      track: t,
      hits: this.trackSets[t]!.countMatches(posting.title),
      // Trusted categories count as half a hit: enough to win ties, not to outvote the title.
      score: this.trackSets[t]!.countMatches(posting.title) + (trusted.includes(t) ? 0.5 : 0),
    }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || tieBreak.indexOf(a.track) - tieBreak.indexOf(b.track));

    const hit = new Set(scored.filter((s) => s.hits > 0).map((s) => s.track));
    const crossover =
      this.tracks.crossover_track_pairs.some(([a, b]) => hit.has(a) && hit.has(b)) ||
      this.crossoverKeywords.firstMatch(`${posting.title}\n${posting.descriptionText}`) !== null;
    return { track: scored[0]?.track ?? null, secondaryTrack: scored[1]?.track ?? null, crossover };
  }
}
