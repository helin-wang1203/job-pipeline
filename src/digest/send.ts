import { appendFileSync } from "node:fs";
import nodemailer from "nodemailer";
import { z } from "zod";
import type { Digest } from "./build.js";

const smtpEnvSchema = z.object({
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().min(1),
  SMTP_PASS: z.string().min(1),
  DIGEST_TO_EMAIL: z.string().min(1),
  DIGEST_FROM_EMAIL: z.string().min(1),
});
export type SmtpEnv = z.infer<typeof smtpEnvSchema>;

/** SMTP settings from env, or null when email is not configured (e.g. local dev). */
export function smtpFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpEnv | null {
  const vars = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = smtpEnvSchema.safeParse(vars);
  return parsed.success ? parsed.data : null;
}

export async function sendEmail(digest: Digest, smtp: SmtpEnv): Promise<void> {
  const transport = nodemailer.createTransport({
    host: smtp.SMTP_HOST,
    port: smtp.SMTP_PORT,
    secure: smtp.SMTP_PORT === 465,
    auth: { user: smtp.SMTP_USER, pass: smtp.SMTP_PASS },
  });
  await transport.sendMail({
    from: smtp.DIGEST_FROM_EMAIL,
    to: smtp.DIGEST_TO_EMAIL,
    subject: digest.subject,
    text: digest.markdown,
    html: digest.html,
  });
}

/** Append the digest to the GitHub Actions job summary when running in Actions. */
export function writeJobSummary(digest: Digest, env: NodeJS.ProcessEnv = process.env): boolean {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path) return false;
  appendFileSync(path, `${digest.markdown}\n`);
  return true;
}
