import { describe, expect, it } from "vitest";
import { parseBank, renderBank } from "../src/scoring/bank.js";
import { writeBankText } from "../src/scoring/bank-write.js";
import { checkEdit, toEdit } from "../src/server/bank-edit.js";
import { renderBankForTailoring } from "../src/tailoring/llm.js";
import { resumeBody } from "../src/tailoring/render.js";
import { loadTemplates } from "../src/tailoring/types.js";
import { BankIndex } from "../src/tailoring/verify.js";
import { EXAMPLE_TEMPLATES } from "./helpers.js";

const BASE = `# My bank
contact: {}
education: []
experience:
  - id: exp-lab
    org: Example Lab
    role: Research Assistant
    dates: 2026
    tracks: [life_sciences]
    bullets:
      - id: exp-lab-b1
        text: Ran protein assays.
projects: []
skills:
  lab techniques: [Western blot, PCR]
`;
const WITH = `${BASE}publications:
  # the poster
  - id: pub-poster
    text: "Doe, J. & Roe, R. (2026). Assay drift in 96-well plates. Poster, Example Society Meeting."
  - id: pub-talk
    text: Doe, J. (2025). Group meeting talk.
    tracks: [data_stats]
`;

const NO_OUTPUT = { resume: { coursework: [], experience: [], projects: [], skills: [] }, cover_letter: [], screening_answers: [] };

describe("publications", () => {
  it("are optional, and a bank without them hashes as it did before the field existed", () => {
    const bank = parseBank(BASE);
    expect(bank.bank.publications).toEqual([]);
    expect(parseBank(`${BASE}publications: []\n`).hash).toBe(bank.hash);
    expect(parseBank(WITH).hash).not.toBe(bank.hash);
    expect(parseBank(WITH).chunksHash).toBe(bank.chunksHash);
    expect(() => parseBank(WITH.replace("pub-talk", "pub-poster"))).toThrow(/duplicate id "pub-poster"/);
    expect(() => parseBank(WITH, ["life_sciences"])).toThrow(/pub-talk names track "data_stats"/);
  });

  it("go on the resume as written, on the tracks they name, where the template has the section", () => {
    const { bank } = parseBank(WITH);
    const templates = loadTemplates(EXAMPLE_TEMPLATES);
    const limits = Object.values(templates.tracks)[0]!;
    templates.tracks = { life_sciences: { ...limits, sections: ["publications"], headings: {} }, data_stats: { ...limits, sections: ["publications"], headings: { publications: "POSTERS & TALKS" } }, plain: { ...limits, sections: ["skills"] } };
    const life = resumeBody(bank, NO_OUTPUT, "life_sciences", templates);
    expect(life).toContain("\\resumesection{PUBLICATIONS AND PRESENTATIONS}");
    expect(life).toContain("Doe, J. \\& Roe, R. (2026). Assay drift in 96-well plates. Poster, Example Society Meeting.");
    expect(life).not.toContain("Group meeting talk");
    const stats = resumeBody(bank, NO_OUTPUT, "data_stats", templates);
    expect(stats).toContain("\\resumesection{POSTERS \\& TALKS}");
    expect(stats).toContain("Group meeting talk");
    expect(resumeBody(bank, NO_OUTPUT, "plain", templates)).toBe("");
    expect(resumeBody(parseBank(BASE).bank, NO_OUTPUT, "life_sciences", templates)).toBe("");
  });

  it("are shown to both models and citable from prose", () => {
    const { bank } = parseBank(WITH);
    expect(renderBank(bank)).toContain("## Publications and presentations\n- [pub-poster] Doe, J. & Roe, R. (2026).");
    expect(renderBankForTailoring(bank)).toContain("- [pub-talk] Doe, J. (2025). Group meeting talk.");
    expect(renderBank(parseBank(BASE).bank)).not.toContain("Publications");
    expect(new BankIndex(bank).sourceOf("pub-talk")).toBe("Doe, J. (2025). Group meeting talk.");
  });

  it("round-trip through the bank editor, keeping comments and leaving a file without them alone", () => {
    const unchanged = checkEdit(toEdit(parseBank(BASE).bank), BASE, [], null);
    expect(unchanged.text).toBe(BASE);
    const loaded = parseBank(WITH);
    expect(writeBankText(WITH, loaded.bank)).toBe(WITH);

    const edit = toEdit(loaded.bank);
    edit.publications.reverse();
    edit.publications.push({ id: "pub-thesis", isNew: true, text: "Doe, J. (2027). Senior thesis.", tracks: [] });
    const check = checkEdit(edit, WITH, [], null, ["life_sciences", "data_stats"]);
    expect(check.errors).toEqual([]);
    expect(check.text).toContain("  # the poster\n  - id: pub-poster\n");
    expect(check.text!.indexOf("pub-talk")).toBeLessThan(check.text!.indexOf("pub-poster"));
    expect(check.text).toMatch(/- id: pub-thesis\n {4}text: Doe, J\. \(2027\)\. Senior thesis\.\n$/);
    expect(check.hashChanged).toBe(true);
    expect(check.chunksChanged).toBe(false);

    const bad = toEdit(loaded.bank);
    bad.publications.push({ id: "paper", isNew: true, text: "x", tracks: [] }, { id: "pub-talk", isNew: true, text: "y", tracks: ["nope"] });
    const errors = checkEdit(bad, WITH, [], null, ["life_sciences", "data_stats"]).errors.map((e) => `${e.path.join(".")}: ${e.message}`);
    expect(errors).toEqual([
      expect.stringMatching(/^publications\.2\.id: A new id is pub- plus/),
      expect.stringMatching(/^publications\.3\.id: The id pub-talk is used twice/),
      expect.stringMatching(/^publications\.3\.tracks: "nope" isn't a track/),
    ]);
  });
});
