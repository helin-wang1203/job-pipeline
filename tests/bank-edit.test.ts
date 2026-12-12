import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseBank } from "../src/scoring/bank.js";
import { writeBankText } from "../src/scoring/bank-write.js";
import { checkEdit, fromEdit, outCitations, toEdit, writeAtomically } from "../src/server/bank-edit.js";
import type { BankEdit } from "../src/server/schemas.js";
import { banksUnderTest, realConfig } from "./helpers.js";

const BANK = `# Owner-maintained source of truth.
# Only the owner edits this file.
contact: {}
education:
  - id: edu-1
    school: Example University
    degree: B.E.
    dates: 2027
    gpa: "3.90"
    honors: []
    coursework: [Signals, Circuits]
experience:
  # The startup job
  - id: exp-app
    org: Startup
    role: Software Engineer
    dates: 2026 – Present
    tracks: [software_data]
    bullets:
      # first bullet's note
      - id: exp-app-b1
        text: Built a mobile app.
        skills: [React Native]
      # second bullet's note
      - id: exp-app-b2
        text: Shipped version 1.0.
      - id: exp-app-b3
        text: Wrote the release checklist.
  # The lab job
  - id: exp-lab
    org: Lab
    role: Assistant
    dates: "2025"
    tracks: [hardware]
    nda: true
    bullets:
      - id: exp-lab-b1
        text: Tested boards.
projects:
  - id: proj-scope
    name: FPGA scope
    tracks: [hardware]
    bullets:
      - id: proj-scope-b1
        text: Built an oscilloscope.
skills:
  languages: [TypeScript, Python]
  tools:
    - Git
`;

const write = (edit: BankEdit, text = BANK) => {
  const built = fromEdit(edit, parseBank(text).bank, []);
  expect(built.errors).toEqual([]);
  return writeBankText(text, built.bank);
};
const edit = () => toEdit(parseBank(BANK).bank);

describe("bank writer", () => {
  it("writes the same text when nothing changed", () => {
    expect(write(edit())).toBe(BANK);
  });

  it.each(banksUnderTest())("writes the $name back unchanged", ({ path }) => {
    const real = readFileSync(path, "utf8");
    expect(write(toEdit(parseBank(real).bank), real)).toBe(real);
  });

  it("changes only what was edited, keeping quoting and flow lists", () => {
    const e = edit();
    e.experience[0]!.bullets[1]!.text = "Shipped version 1.0 to both stores.";
    e.skills[0]!.items.push("Go");
    e.education[0]!.location = "Springfield, ST";
    const out = write(e);
    expect(out).toBe(
      BANK.replace("Shipped version 1.0.", "Shipped version 1.0 to both stores.")
        .replace("languages: [TypeScript, Python]", "languages: [TypeScript, Python, Go]")
        .replace("    coursework: [Signals, Circuits]\n", "    coursework: [Signals, Circuits]\n    location: Springfield, ST\n"),
    );
  });

  it("moves each item's comment with it when bullets and entries are reordered, the first ones included", () => {
    const e = edit();
    e.experience[0]!.bullets.reverse();
    e.experience.reverse();
    const out = write(e);
    expect(out).toContain(`experience:
  # The lab job
  - id: exp-lab`);
    expect(out).toContain(`  # The startup job
  - id: exp-app`);
    expect(out).toContain(`    bullets:
      - id: exp-app-b3
        text: Wrote the release checklist.
      # second bullet's note
      - id: exp-app-b2
        text: Shipped version 1.0.
      # first bullet's note
      - id: exp-app-b1`);
    expect(out.startsWith("# Owner-maintained source of truth.\n# Only the owner edits this file.\n")).toBe(true);
    expect(parseBank(out).hash).not.toBe(parseBank(BANK).hash);
  });

  it("drops a deleted item's comment with it, the first bullet's included", () => {
    const e = edit();
    e.experience[0]!.bullets.shift();
    const out = write(e);
    expect(out).not.toContain("first bullet's note");
    expect(out).toContain(`    bullets:
      # second bullet's note
      - id: exp-app-b2`);
    e.experience.shift();
    const out2 = write(e);
    expect(out2).not.toContain("The startup job");
    expect(out2).toContain("experience:\n  # The lab job\n  - id: exp-lab");
  });

  it("removes a cleared optional field, keeps keys it doesn't know, and never writes contact details", () => {
    const text = BANK.replace("    gpa: \"3.90\"\n", "    gpa: \"3.90\"\n    note: kept\n").replace("contact: {}", "contact: { phone: x }");
    const e = toEdit(parseBank(text).bank);
    e.education[0]!.gpa = "";
    const out = write(e, text);
    expect(out).not.toContain("gpa");
    expect(out).toContain("note: kept");
    expect(out).toContain("contact: {}");
  });

  it("moves a skill group's comment with it, the first group's included, and puts a missing contact key first", () => {
    const text = BANK.replace("skills:\n  languages:", "skills:\n  # about languages\n  languages:").replace("  tools:\n", "  # about tools\n  tools:\n");
    const e = toEdit(parseBank(text).bank);
    e.skills.reverse();
    expect(write(e, text)).toMatch(/skills:\n  # about tools\n  tools:\n    - Git\n  # about languages\n  languages: \[TypeScript, Python\]\n$/);
    e.skills = e.skills.filter((g) => g.group !== "languages");
    expect(write(e, text)).toMatch(/skills:\n  # about tools\n  tools:\n    - Git\n$/);
    const noContact = BANK.replace("contact: {}\n", "");
    expect(write(toEdit(parseBank(noContact).bank), noContact)).toMatch(/^# Owner-maintained source of truth.\n# Only the owner edits this file.\ncontact: {}\neducation:/);
  });

  it("turns an empty flow list into a block list once it has items", () => {
    const text = BANK.replace(/projects:\n[\s\S]*?skills:/, "projects: []\nskills:");
    const e = toEdit(parseBank(text).bank);
    e.projects.push({ id: "proj-radio", name: "Radio", dates: "", tracks: ["hardware"], bullets: [] });
    expect(write(e, text)).toContain("projects:\n  - id: proj-radio\n    name: Radio\n");
  });

  it("writes new entries and bullets in the file's style", () => {
    const e = edit();
    e.projects.push({ id: "proj-radio", name: "Radio", dates: "", tracks: ["hardware"], bullets: [{ id: null, text: "Built a receiver.", skills: [], metrics: [] }] });
    e.experience[1]!.bullets.push({ id: null, text: "Logged results.", skills: ["Excel"], metrics: [] });
    const out = write(e);
    expect(out).toContain(`      - id: exp-lab-b2
        text: Logged results.
        skills:
          - Excel
        metrics: []
projects:`);
    expect(out).toContain(`  - id: proj-radio
    name: Radio
    tracks:
      - hardware
    bullets:
      - id: proj-radio-b1
        text: Built a receiver.`);
    expect(parseBank(out).bank.projects.map((p) => p.id)).toEqual(["proj-scope", "proj-radio"]);
  });
});

describe("atomic write", () => {
  it("follows a symlink and keeps the file's mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "bank-"));
    try {
      const target = join(dir, "real.yaml");
      writeFileSync(target, "old");
      chmodSync(target, 0o600);
      symlinkSync(target, join(dir, "link.yaml"));
      writeAtomically(join(dir, "link.yaml"), "new");
      expect(lstatSync(join(dir, "link.yaml")).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("new");
      // Windows keeps no permission bits beyond read-only.
      if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bank edit ids", () => {
  it("never reuses a bullet number, including one only a packet in out/ still cites", () => {
    const e = edit();
    e.experience[0]!.bullets.pop(); // b3, cited by nothing
    e.experience[0]!.bullets.push({ id: null, text: "New.", skills: [], metrics: [] });
    // b3 is still in the file this edit starts from, so the new bullet is b4.
    expect(fromEdit(e, parseBank(BANK).bank, []).newIds).toEqual([{ path: ["experience", 0, "bullets", 2], id: "exp-app-b4" }]);
    // Once b3's deletion is saved, nothing records it, so its number can come back.
    const saved = parseBank(write((() => {
      const d = edit();
      d.experience[0]!.bullets.pop();
      return d;
    })())).bank;
    expect(fromEdit(e, saved, []).newIds[0]!.id).toBe("exp-app-b3");
    // But not while a packet in out/ still cites it, or a later number.
    expect(fromEdit(e, saved, ["exp-app-b3"]).newIds[0]!.id).toBe("exp-app-b4");
    expect(fromEdit(e, saved, ["exp-app-b7"]).newIds[0]!.id).toBe("exp-app-b8");
    const two = edit();
    two.experience[0]!.bullets.push({ id: null, text: "A.", skills: [], metrics: [] }, { id: null, text: "B.", skills: [], metrics: [] });
    expect(fromEdit(two, parseBank(BANK).bank, []).newIds.map((n) => n.id)).toEqual(["exp-app-b4", "exp-app-b5"]);
  });

  it("refuses bad, taken, or moved ids", () => {
    const bank = parseBank(BANK).bank;
    const errors = (change: (e: BankEdit) => void, cited: string[] = []) => {
      const e = edit();
      change(e);
      return fromEdit(e, bank, cited).errors.map((p) => [p.path.join("."), p.message]);
    };
    const project = (id: string) => (e: BankEdit) => e.projects.push({ id, name: "X", dates: "", tracks: ["hardware"], bullets: [] });
    expect(errors(project("proj-Radio"))[0]![1]).toMatch(/lowercase/);
    expect(errors(project("exp-radio"))[0]![1]).toMatch(/proj-/);
    expect(errors(project("proj-scope-b2"))[0]![1]).toMatch(/can't end in -b/);
    expect(errors(project("exp-app"))[0]![1]).toMatch(/already an entry in experience/);
    expect(errors(project("proj-old"), ["proj-old"])[0]![1]).toMatch(/a packet in out\/ cites it/);
    expect(errors(project("proj-scope"))[0]![1]).toMatch(/used twice/);
    // Deleting an entry and adding a new one under its id would point its citations at the new one.
    const readd = (e: BankEdit) => {
      e.projects.splice(0, 1);
      e.projects.push({ id: "proj-scope", isNew: true, name: "X", dates: "", tracks: ["hardware"], bullets: [] });
    };
    expect(errors(readd)[0]).toEqual(["projects.0.id", "proj-scope was used before (by an entry in the bank, or a packet in out/ cites it); choose another."]);
    expect(errors((e) => e.projects[0]!.bullets.push(e.experience[0]!.bullets[0]!))[0]).toEqual([
      "projects.0.bullets.1",
      "exp-app-b1 isn't a bullet of proj-scope; bullets keep their ids and can't move between entries.",
    ]);
    expect(errors((e) => (e.experience[0]!.bullets[0]!.id = "exp-app-b9"))[0]![1]).toMatch(/isn't a bullet of exp-app/);
  });
});

describe("bank check", () => {
  const config = realConfig();
  it("refuses an invalid bank with errors at their fields, and writes nothing", () => {
    const e = edit();
    e.experience[0]!.bullets[0]!.text = "";
    e.projects[0]!.tracks = [];
    e.skills[1]!.group = "languages";
    const check = checkEdit(e, BANK, [], config.tailoring);
    expect(check.text).toBeNull();
    expect(check.errors.map((p) => p.path.join("."))).toEqual(
      expect.arrayContaining(["experience.0.bullets.0.text", "projects.0.tracks", "skills.1.group"]),
    );
    const empty = edit();
    empty.experience = [];
    empty.projects = [];
    expect(checkEdit(empty, BANK, [], config.tailoring).errors).toEqual([{ path: [], message: expect.stringMatching(/has no experience or projects yet/) }]);
  });

  it("says what a save changes: scores always, the ranker only for its inputs", () => {
    const gpa = edit();
    gpa.education[0]!.gpa = "3.95";
    expect(checkEdit(gpa, BANK, [], config.tailoring)).toMatchObject({ errors: [], hashChanged: true, chunksChanged: false });
    const bullet = edit();
    bullet.experience[0]!.bullets[0]!.text = "Built a mobile app for iOS.";
    expect(checkEdit(bullet, BANK, [], config.tailoring)).toMatchObject({ hashChanged: true, chunksChanged: true });
    expect(checkEdit(edit(), BANK, [], config.tailoring)).toMatchObject({ hashChanged: false, chunksChanged: false });
  });

  it("flags a bullet the tailoring check would reject in the owner's own words, without blocking", () => {
    const e = edit();
    // A tool-like word inside a bullet is in its own source, so a flag here would mean the check is wrong.
    e.experience[0]!.bullets[0]!.text = "Built a mobile app in React Native.";
    expect(checkEdit(e, BANK, [], config.tailoring).selfCheck).toEqual([]);
    expect(checkEdit(e, BANK, [], config.tailoring).text).not.toBeNull();
  });
});

describe("packet citations", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "out-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("collects bank ids from packets and failed drafts", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    mkdirSync(join(dir, a));
    mkdirSync(join(dir, b));
    mkdirSync(join(dir, "attempt"));
    writeFileSync(join(dir, a, "packet.json"), JSON.stringify({ output: { experience: [{ id: "exp-app", bullets: [{ source_id: "exp-app-b4", text: "x" }] }] } }));
    writeFileSync(join(dir, b, "draft-failed.json"), JSON.stringify({ cover_letter: [{ source_ids: ["exp-app-b4", "skills"] }] }));
    writeFileSync(join(dir, b, "packet.json"), "{ not json");
    expect(Object.fromEntries(outCitations(dir))).toEqual({ "exp-app": [a], "exp-app-b4": [a, b] });
    expect(outCitations(join(dir, "missing")).size).toBe(0);
  });
});
