/**
 * A track id: a key of `tracks` in config/tracks.yaml. Each copy of the pipeline
 * defines its own (1 to MAX_TRACKS), so code never names one; it reads them from config.
 */
export type Track = string;
export const TRACK_ID = /^[a-z][a-z0-9_]*$/;
export const MAX_TRACKS = 5;

export const ATS_TYPES = ["greenhouse", "lever", "ashby", "workday", "other"] as const;
export type Ats = (typeof ATS_TYPES)[number];

export const COMPANY_SIZES = ["startup", "growth", "large"] as const;
export type CompanySize = (typeof COMPANY_SIZES)[number];

/** Job sites whose alert emails the email-alerts source reads. */
export const ALERT_SITES = ["linkedin", "handshake", "indeed", "wellfound"] as const;
export type AlertSite = (typeof ALERT_SITES)[number];

export const FLAGS = ["phd", "citizenship", "clearance"] as const;
export type Flag = (typeof FLAGS)[number];

export const APPLICATION_STATUSES = ["new", "shortlisted", "packet_ready", "applied", "interview", "rejected", "offer", "skipped"] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** Base pay in USD per year. min === max for a single figure. */
export type Pay = { min: number; max: number };

export type NormalizedPosting = {
  id: string; // sha256 of normalized(company) + normalized(title) + normalized(location)
  source: string; // "greenhouse" | "lever" | "ashby" | "simplify-newgrad" | ...
  sourceUrl: string; // where we found it
  applyUrl: string; // where the owner applies
  company: string;
  title: string;
  location: string[]; // may include "Remote"
  remote: boolean | null;
  postedAt: string | null; // ISO date
  descriptionText: string; // HTML stripped
  ats: Ats | null;
  pay: Pay | null; // base pay, when the source states it or the description has it
  raw: unknown; // original payload, stored for debugging
};

/** Source-specific signals that are not part of the posting itself. */
export type PostingHints = {
  /** Track hints used only to break ties (e.g. from the watchlist). */
  tracks?: Track[];
  /** Tracks from a curated category; also satisfies the relevance check. */
  trustedTracks?: Track[];
  /** Source is curated for new grads, so the early-career include check is skipped. */
  earlyCareer?: boolean;
  /** Source marks this as an internship (e.g. Ashby employmentType "Intern"). */
  internship?: boolean;
  /** Flags the source states explicitly (e.g. Simplify's sponsorship field). */
  flags?: Flag[];
  /** Company size from the watchlist; unknown for aggregated sources. */
  size?: CompanySize;
  /** applyUrl is shared by several postings (e.g. roles in one HN post), so it must not be used to dedupe. */
  sharedApplyUrl?: boolean;
};

export type SourcedPosting = { posting: NormalizedPosting; hints: PostingHints };

export type PostingStatus = "included" | "excluded" | "internship";

export type Evaluation = {
  status: PostingStatus;
  reason: string | null;
  track: Track | null;
  secondaryTrack: Track | null;
  crossover: boolean;
  flags: Flag[];
  companySize: CompanySize | null;
};

export type SourceError = { source: string; target: string; message: string };
