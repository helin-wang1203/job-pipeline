import type { SourcesConfig } from "../config.js";
import type { HttpClient } from "../http.js";
import { detectAts, postingId } from "../text.js";
import type { AlertSite, SourcedPosting } from "../types.js";
import { GmailClient, labelQuery, type EmailMessage, type GmailCredentials } from "./gmail.js";

type AlertsConfig = SourcesConfig["email_alerts"];

/** Postings from alert emails have sources "email-linkedin", "email-indeed", and so on. */
export const EMAIL_SOURCE_PREFIX = "email-";
export const isEmailSource = (source: string) => source.startsWith(EMAIL_SOURCE_PREFIX);

/** One job listed in an alert email. */
export type AlertJob = { title: string; company: string; location: string[]; url: string };

export type AlertParser = (msg: EmailMessage) => AlertJob[];

/**
 * Parsers per site. Each is written against real sample emails, with a
 * trimmed, de-identified sample saved under tests/fixtures/email/. A site
 * without a parser is skipped and counted, so `check-gmail` can say which
 * emails are waiting on one.
 */
export const ALERT_PARSERS: Partial<Record<AlertSite, AlertParser>> = {};

/** The site an email comes from, by its From address's domain (subdomains included), or null. */
export function siteFor(from: string, senders: AlertsConfig["senders"]): AlertSite | null {
  const address = /<([^>]+)>/.exec(from)?.[1] ?? from;
  const domain = address.split("@")[1]?.trim().toLowerCase();
  if (!domain) return null;
  for (const [sender, site] of Object.entries(senders)) {
    const s = sender.toLowerCase();
    if (domain === s || domain.endsWith(`.${s}`)) return site;
  }
  return null;
}

/** Drops utm_* tracking parameters, so the same job from two emails gets the same link. */
export function stripTracking(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) if (/^utm_/i.test(key)) u.searchParams.delete(key);
    return u.toString();
  } catch {
    return url;
  }
}

export type AlertParseResult = {
  postings: SourcedPosting[];
  /** Messages from a known site whose parser isn't built yet, by site. */
  awaitingParser: Partial<Record<AlertSite, number>>;
  /** Messages in the label from senders not in `senders`. */
  unknownSender: number;
};

/**
 * Turns alert emails into postings. Only the job's title, company, location,
 * and link are kept; `raw` records the site and message id, never the email.
 */
export function parseAlertMessages(
  messages: EmailMessage[],
  cfg: AlertsConfig,
  parsers: Partial<Record<AlertSite, AlertParser>> = ALERT_PARSERS,
): AlertParseResult {
  const result: AlertParseResult = { postings: [], awaitingParser: {}, unknownSender: 0 };
  for (const msg of messages) {
    const site = siteFor(msg.from, cfg.senders);
    if (!site) {
      result.unknownSender++;
      continue;
    }
    const parse = parsers[site];
    if (!parse) {
      result.awaitingParser[site] = (result.awaitingParser[site] ?? 0) + 1;
      continue;
    }
    for (const job of parse(msg)) {
      const location = job.location.map((l) => l.trim()).filter(Boolean);
      const applyUrl = stripTracking(job.url);
      result.postings.push({
        posting: {
          id: postingId(job.company, job.title, location),
          source: `${EMAIL_SOURCE_PREFIX}${site}`,
          sourceUrl: `https://mail.google.com/mail/#all/${msg.id}`,
          applyUrl,
          company: job.company.trim(),
          title: job.title.trim(),
          location,
          remote: location.some((l) => /remote/i.test(l)) ? true : null,
          postedAt: msg.receivedAt,
          descriptionText: "",
          pay: null,
          ats: detectAts(applyUrl),
          raw: { site, messageId: msg.id },
        },
        hints: { earlyCareer: cfg.early_career },
      });
    }
  }
  return result;
}

/** Sender domains whose site has a parser; only these are worth fetching on a daily run. */
export function parsedSenderDomains(cfg: AlertsConfig, parsers: Partial<Record<AlertSite, AlertParser>> = ALERT_PARSERS): string[] {
  return Object.entries(cfg.senders)
    .filter(([, site]) => parsers[site])
    .map(([domain]) => domain);
}

/** Reads recent emails in the alert label, from `fromDomains` only when given. */
export async function readAlertEmails(
  http: HttpClient,
  cfg: AlertsConfig,
  creds: GmailCredentials,
  opts: { label: string; days?: number; fromDomains?: string[] },
): Promise<EmailMessage[]> {
  const gmail = new GmailClient(http, creds);
  const ids = await gmail.listMessageIds(labelQuery(opts.label, opts.days ?? cfg.lookback_days, opts.fromDomains), cfg.max_messages);
  const messages: EmailMessage[] = [];
  for (const id of ids) messages.push(await gmail.getMessage(id));
  return messages;
}
