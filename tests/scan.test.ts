import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatScan, personalData, publishableFiles, scan, scanFiles, TERMS_FILE } from "../src/setup/scan.js";

const ROOT = join(import.meta.dirname, "..");

const BANK = `
education:
  - id: edu-1
    school: Northfield Institute, School of Applied Science
    coursework: ["EE 410: Signals for Imaging Systems and Sensors"]
experience:
  - id: exp-1
    org: Quillfeather Labs
    bullets:
      - id: exp-1-b1
        text: Calibrated a seven-channel photodiode array against a reference lamp.
  - id: exp-2
    org: Northfield Institute, Mathematics (Prof. Ada Example)
    bullets: []
projects:
  - id: proj-1
    name: Tide gauge logger for the harbor club
    bullets: []
`;

let dir: string;
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scan-"));
  write("profile/experience_bank.yaml", BANK);
  write(".env", 'CONTACT_NAME="Robin Placeholder"\nCONTACT_EMAIL=robin@placeholder.example\nCONTACT_PHONE=\nANTHROPIC_API_KEY=sk-not-a-term\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const found = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) write(path, text);
  return scanFiles(dir, Object.keys(files), personalData(dir)).map((h) => `${h.file}:${h.line} ${h.found}`);
};

describe("scan", () => {
  it("finds contact details, schools, and employers, whatever the case", () => {
    expect(found({ "src/a.ts": "// by robin placeholder\nconst to = 'Robin@Placeholder.example';\n", "docs/b.md": "Built at QUILLFEATHER LABS.\nNorthfield Institute\n" })).toEqual([
      "src/a.ts:1 Robin Placeholder",
      "src/a.ts:2 robin@placeholder.example",
      "docs/b.md:1 Quillfeather Labs",
      "docs/b.md:2 Northfield Institute",
    ]);
  });

  it("takes each part of a school or employer, but not a one-word department", () => {
    const terms = personalData(dir).terms.map((t) => t.text);
    expect(terms).toEqual(expect.arrayContaining(["School of Applied Science", "Prof. Ada Example"]));
    expect(terms).not.toContain("Mathematics");
    expect(terms).not.toContain("sk-not-a-term");
  });

  it("finds wording copied from the bank, and not a shorter overlap", () => {
    expect(found({ "tests/x.test.ts": 'text: "Calibrated a seven-channel photodiode array in the lab."\n' })).toEqual([
      "tests/x.test.ts:1 calibrated a seven channel photodiode",
      "tests/x.test.ts:1 a seven channel photodiode array",
    ]);
    expect(found({ "tests/y.test.ts": "A photodiode array against a wall.\ncourseName('EE 410: Signals for Imaging Systems')\nthe tide gauge logger for the harbor\n" })).toEqual([
      "tests/y.test.ts:2 ee 410 signals for imaging",
      "tests/y.test.ts:2 410 signals for imaging systems",
      "tests/y.test.ts:3 tide gauge logger for the",
      "tests/y.test.ts:3 gauge logger for the harbor",
    ]);
  });

  it("allows the name in the license, and whatever the terms file allows", () => {
    expect(found({ LICENSE: "Copyright (c) Robin Placeholder\n" })).toEqual([]);
    write(TERMS_FILE, "# mine\nharbor club\nRobin Placeholder | docs/design.md\nok: calibrated a seven-channel photodiode array\n");
    expect(found({ "docs/design.md": "Robin Placeholder\n", "docs/other.md": "Robin Placeholder at the Harbor Club\n", "a.ts": "Calibrated a seven-channel photodiode array\n", LICENSE: "Robin Placeholder\n" })).toEqual([
      "docs/other.md:1 Robin Placeholder",
      "docs/other.md:1 harbor club",
    ]);
  });

  it("skips binary files", () => {
    expect(found({ "model.onnx": "Quillfeather Labs\0\0" })).toEqual([]);
  });

  it("scans what git tracks, leaving out a private copy's own folders", () => {
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    write("src/a.ts", "ok\n");
    write("config/profile.yaml", "about: Robin Placeholder\n");
    write("docs/b.md", "Quillfeather Labs\n");
    write("untracked.md", "Quillfeather Labs\n");
    git("init", "-q");
    git("add", "-f", "src", "config", "docs", "profile", ".env");
    expect(publishableFiles(dir).sort()).toEqual(["docs/b.md", "src/a.ts"]);
    const result = scan(dir);
    expect(result.hits).toEqual([{ file: "docs/b.md", line: 1, found: "Quillfeather Labs", from: "the bank's schools and employers" }]);
    expect(formatScan(result)).toMatch(/1 line to look at:\n {2}docs\/b\.md:1/);

    // A public clone has nothing personal of its own, and is checked against a private copy elsewhere.
    const clone = mkdtempSync(join(tmpdir(), "scan-public-"));
    try {
      writeFileSync(join(clone, "README.md"), "Made at Quillfeather Labs\n");
      spawnSync("git", ["init", "-q"], { cwd: clone });
      spawnSync("git", ["add", "."], { cwd: clone });
      expect(formatScan(scan(clone))).toMatch(/Nothing to compare against/);
      expect(scan(clone, dir).hits.map((h) => h.file)).toEqual(["README.md"]);
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it("says so when a folder isn't a git repository", () => {
    expect(() => publishableFiles(dir)).toThrow(/Couldn't list the tracked files/);
  });

  // In a private copy (a bank, .env, or terms file is here), the code that would be published holds nothing from them.
  it.skipIf(!["profile/experience_bank.yaml", ".env", TERMS_FILE].some((f) => existsSync(join(ROOT, f))))("finds nothing personal in this repository's publishable files", () => {
    const result = scan(ROOT);
    expect(formatScan(result), formatScan(result)).toMatch(/Nothing personal found/);
  });
});
