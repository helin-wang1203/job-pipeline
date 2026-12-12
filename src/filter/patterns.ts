/**
 * Patterns in config are either plain phrases or `/regex/` strings.
 * Plain phrases are matched case-insensitively and never inside a longer
 * word, so "lead" does not match "leading" and "engineer i" does not match
 * "engineer ii".
 */
export function compilePattern(pattern: string, extraFlags = ""): RegExp {
  const flags = `i${extraFlags}`;
  const literal = /^\/(.+)\/$/s.exec(pattern);
  if (literal) return new RegExp(literal[1]!, flags);
  const escaped = pattern.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, flags);
}

export class PatternSet {
  private readonly compiled: { source: string; re: RegExp }[];

  constructor(patterns: string[]) {
    this.compiled = patterns.map((source) => ({ source, re: compilePattern(source) }));
  }

  /** The first configured pattern that matches, or null. */
  firstMatch(text: string): string | null {
    return this.compiled.find(({ re }) => re.test(text))?.source ?? null;
  }

  countMatches(text: string): number {
    return this.compiled.filter(({ re }) => re.test(text)).length;
  }
}
