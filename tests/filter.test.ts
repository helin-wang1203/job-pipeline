import { describe, expect, it } from "vitest";
import { Evaluator } from "../src/filter/evaluate.js";
import { compilePattern } from "../src/filter/patterns.js";
import { NOW, posting, realConfig } from "./helpers.js";

const config = realConfig();
const evaluator = new Evaluator(config.filters, config.tracks, config.profile);
const evaluate = (...args: Parameters<typeof posting>) => evaluator.evaluate(posting(...args), {}, NOW);

describe("pattern syntax", () => {
  it("matches plain phrases case-insensitively, never inside a longer word", () => {
    expect(compilePattern("lead").test("Team Lead, Platform")).toBe(true);
    expect(compilePattern("lead").test("Leading-edge Software Engineer")).toBe(false);
    expect(compilePattern("engineer i").test("Software Engineer I")).toBe(true);
    expect(compilePattern("engineer i").test("Software Engineer II")).toBe(false);
    expect(compilePattern("engineer i").test("Engineer in Test")).toBe(false);
    expect(compilePattern("sr.").test("Sr. Engineer")).toBe(true);
    expect(compilePattern("intern").test("Internal Tools Engineer")).toBe(false);
  });

  it("treats /…/ as a regex", () => {
    expect(compilePattern("/ph\\.?d/").test("Ph.D. preferred")).toBe(true);
  });
});

describe("include rules", () => {
  it.each([
    "Software Engineer, New Grad",
    "New Graduate Engineer, Electrical",
    "Early Career Firmware Engineer",
    "Entry-Level Data Analyst",
    "2027 Hardware Engineer",
    "Software Engineer I",
    "Junior Backend Developer",
    "Associate Data Engineer",
  ])("includes %s", (title) => {
    expect(evaluate({ title }).status).toBe("included");
  });

  it("includes on a description signal", () => {
    expect(evaluate({ title: "Software Engineer", descriptionText: "Open to recent graduates and early career engineers." }).status).toBe("included");
    expect(evaluate({ title: "Software Engineer", descriptionText: "Requires 0-2 years of experience." }).status).toBe("included");
  });

  it("excludes a role with no early-career signal", () => {
    expect(evaluate({ title: "Software Engineer", descriptionText: "Build things." })).toMatchObject({
      status: "excluded",
      reason: "no early-career signal",
    });
  });

  it("does not treat 'associate's degree' in the description as a signal", () => {
    expect(evaluate({ title: "Software Engineer", descriptionText: "An associate degree is required." }).status).toBe("excluded");
  });

  it("skips the early-career check for startups, but still applies seniority and years", () => {
    const startup = { size: "startup" as const };
    const r = evaluator.evaluate(posting({ title: "Software Engineer" }), startup, NOW);
    expect(r).toMatchObject({ status: "included", companySize: "startup" });
    expect(evaluator.evaluate(posting({ title: "Senior Software Engineer" }), startup, NOW).status).toBe("excluded");
    expect(evaluator.evaluate(posting({ title: "Software Engineer", descriptionText: "5+ years of experience" }), startup, NOW).status).toBe(
      "excluded",
    );
  });

  it("keeps the early-career check for growth and large companies", () => {
    for (const size of ["growth", "large"] as const) {
      expect(evaluator.evaluate(posting({ title: "Software Engineer" }), { size }, NOW)).toMatchObject({
        status: "excluded",
        reason: "no early-career signal",
      });
    }
  });

  it("skips the early-career check for companies listed by name, without making them startups", () => {
    const r = evaluator.evaluate(posting({ company: "Quantinuum", title: "FPGA Design Engineer - 1091" }), { size: "growth" }, NOW);
    expect(r).toMatchObject({ status: "included", companySize: "growth" });
    expect(evaluator.evaluate(posting({ company: "Quantinuum", title: "Senior FPGA Engineer" }), { size: "growth" }, NOW).status).toBe(
      "excluded",
    );
    expect(evaluator.evaluate(posting({ company: "Quantinuum", title: "Advanced Optical Engineer - 972" }), { size: "growth" }, NOW).status).toBe(
      "excluded",
    );
    expect(evaluate({ title: "New Grad Software Engineer, Advanced Analytics" }).status).toBe("included");
    expect(evaluator.evaluate(posting({ company: "Other Quantum Co", title: "FPGA Design Engineer" }), { size: "growth" }, NOW)).toMatchObject({
      status: "excluded",
      reason: "no early-career signal",
    });
  });

  it("skips the early-career check for curated sources", () => {
    const r = evaluator.evaluate(posting({ title: "Software Engineer" }), { earlyCareer: true }, NOW);
    expect(r.status).toBe("included");
  });
});

describe("exclude rules", () => {
  it.each(["Senior Software Engineer, New Grad", "Sr. Software Engineer", "Staff Engineer", "Principal Data Scientist", "Lead Firmware Engineer", "Engineering Manager", "Director of Software", "Head of Data"])(
    "excludes title %s",
    (title) => {
      expect(evaluate({ title }).status).toBe("excluded");
    },
  );

  it("excludes level II+ titles but keeps level I", () => {
    expect(evaluate({ title: "Software Engineer II, New Grad" }).status).toBe("excluded");
    expect(evaluate({ title: "Data Analyst III, Entry Level" }).status).toBe("excluded");
    expect(evaluate({ title: "Software Engineer I" }).status).toBe("included");
  });

  it("does not treat 'Member of Technical Staff' as a staff-level title", () => {
    expect(evaluate({ title: "Member of Technical Staff, New Grad" }).status).toBe("included");
    expect(evaluate({ title: "Staff Software Engineer, New Grad" }).status).toBe("excluded");
  });

  it.each([
    ["3+ years of experience with Python", 3],
    ["5-7 years of relevant industry experience", 5],
    ["minimum 4 years' experience", 4],
    ["8 years in technical leadership roles", 8],
    ["3+ years of production-grade C++", 3],
    ["3 years or more of airframe experience", 3],
    ["Robotics Software Engineer (Experienced, 3–6 yrs)", 3],
    ["4+ yrs backend", 4],
  ])("excludes descriptions requiring %s", (text, years) => {
    expect(evaluate({ descriptionText: text })).toMatchObject({ status: "excluded", reason: `requires ${years}+ years` });
  });

  it.each([
    "0-2 years of experience",
    "1+ years of experience",
    "2 years of relevant experience",
    "For over 60 years, we have built radios. New grads welcome.",
    "This 3 year program rotates new graduates across teams.",
  ])("keeps %s", (text) => {
    expect(evaluate({ descriptionText: text }).status).toBe("included");
  });

  it("drops postings older than max_age_days", () => {
    expect(evaluate({ postedAt: "2026-08-01T00:00:00Z" })).toMatchObject({ status: "excluded", reason: "older than 45 days" });
    expect(evaluate({ postedAt: "2026-09-10T00:00:00Z" }).status).toBe("included");
    expect(evaluate({ postedAt: null }).status).toBe("included");
  });

  it("exempts configured sources from the age cutoff", () => {
    const exempt = new Evaluator({ ...config.filters, max_age_exempt_sources: ["lever"] }, config.tracks, config.profile);
    const old = { postedAt: "2024-01-01T00:00:00Z" };
    expect(exempt.evaluate(posting({ ...old, source: "lever" }), {}, NOW).status).toBe("included");
    expect(exempt.evaluate(posting({ ...old, source: "greenhouse" }), {}, NOW).status).toBe("excluded");
  });

  it("drops titles that match no track", () => {
    expect(evaluate({ title: "New Grad Customer Experience Associate" })).toMatchObject({ status: "excluded", reason: "title matches no track" });
  });
});

describe("company exclusions", () => {
  it.each([
    ["RTX", "rtx"],
    ["General Dynamics Mission Systems", "general dynamics"],
    ["L3Harris Technologies", "l3harris"],
    ["Northrop Grumman", "northrop grumman"],
    ["Johns Hopkins Applied Physics Laboratory", "johns hopkins applied physics"],
    ["Draper", "/^(?:the charles stark )?draper(?: laboratory)?$/"],
    ["Agile Defense", "/\\bdefen[cs]e\\b/"],
    ["Ensign-Bickford Aerospace & Defense Company", "/\\bdefen[cs]e\\b/"],
  ])("excludes %s", (company, pattern) => {
    expect(evaluate({ company })).toMatchObject({ status: "excluded", reason: `company: ${pattern}` });
  });

  it("excludes before anything else, including internships", () => {
    expect(evaluate({ company: "Anduril", title: "Software Engineer Intern" }).status).toBe("excluded");
  });

  it.each(["Draper Associates", "Waymo", "Reality Defender", "Johns Hopkins University", "Boeing"])("keeps %s", (company) => {
    expect(evaluate({ company }).status).toBe("included");
  });
});

describe("US-only location", () => {
  // Real location strings seen from the sources.
  it.each([
    [["Austin, TX"]],
    [["NYC"]],
    [["Remote in USA"]],
    [["REMOTE (US/Canada)"]],
    [["London, UK", "New York, NY"]],
    [["Paris, TX"]],
    [["New London, CT"]],
    [["Ontario, CA"]],
    [["REMOTE (Worldwide)"]],
    [["Washington"]],
    [["Remote"]],
    [["ONSITE"]],
    [[]],
  ])("keeps %j", (location) => {
    expect(evaluate({ location }).status).toBe("included");
  });

  it.each([
    [["London, UK"], "London, UK"],
    [["Toronto, ON, Canada"], "Toronto, ON, Canada"],
    [["Remote in Canada"], "Remote in Canada"],
    [["Remote", "Berlin, Germany"], "Berlin, Germany"],
    [["Bengaluru"], "Bengaluru"],
    [["Mexico City"], "Mexico City"],
    [["REMOTE (preferred CET ±2: Spain, UK, Poland, Romania)"], "REMOTE (preferred CET ±2: Spain, UK, Poland, Romania)"],
  ])("excludes %j", (location, reason) => {
    expect(evaluate({ location })).toMatchObject({ status: "excluded", reason: `location: ${reason}` });
  });

  it("matches state codes case-sensitively", () => {
    expect(evaluate({ location: ["Remote, in Germany"] }).status).toBe("excluded");
  });
});

describe("internships", () => {
  it.each([
    "Software Engineering Intern",
    "Summer 2027 Hardware Internship",
    "Electrical Engineer Co-op",
    "Summer 2026 Data Analyst",
    "RF Hardware Associate (Summer 2027)",
    "FPGA Associate (Winter 2027)",
  ])("separates %s", (title) => {
    expect(evaluate({ title }).status).toBe("internship");
  });

  it("does not treat a new-grad start date as an internship", () => {
    expect(evaluate({ title: "Software Engineer, New Grad (Summer 2027 start)" }).status).toBe("included");
  });

  it("honors the source's internship hint", () => {
    expect(evaluator.evaluate(posting(), { internship: true }, NOW).status).toBe("internship");
  });
});

describe("flags", () => {
  it("flags PhD, citizenship, and clearance without excluding", () => {
    const r = evaluate({
      descriptionText:
        "PhD in Physics preferred. Must be a U.S. citizen. Ability to obtain a security clearance. New grads welcome.",
    });
    expect(r.status).toBe("included");
    expect(r.flags).toEqual(["phd", "citizenship", "clearance"]);
  });

  it("does not flag an unrelated mention", () => {
    expect(evaluate({ descriptionText: "Our founders hold PhDs. New grads welcome." }).flags).toEqual([]);
  });

  it("merges flags supplied by the source", () => {
    expect(evaluator.evaluate(posting(), { flags: ["citizenship"] }, NOW).flags).toEqual(["citizenship"]);
  });
});

describe("tracks", () => {
  it.each([
    ["Software Engineer, New Grad", "software_data"],
    ["New Grad Data Analyst", "software_data"],
    ["Early Career RF Engineer", "hardware"],
    ["New Grad FPGA Engineer", "hardware"],
    ["Quantum Research Scientist, New Grad", "quantum_research"],
    ["Quantitative Researcher, New Grad", "quantum_research"],
  ])("assigns %s to %s", (title, track) => {
    expect(evaluate({ title }).track).toBe(track);
  });

  it("assigns a secondary track", () => {
    expect(evaluate({ title: "New Grad Embedded Software Engineer" })).toMatchObject({ track: "software_data", secondaryTrack: "hardware" });
  });

  it("uses watchlist hints to break ties", () => {
    const r = evaluator.evaluate(posting({ title: "New Grad Embedded Software Engineer" }), { tracks: ["hardware"] }, NOW);
    expect(r.track).toBe("hardware");
  });

  it("falls back to a curated category when the title has no keyword", () => {
    const r = evaluator.evaluate(posting({ title: "New Grad Engineer" }), { trustedTracks: ["hardware"] }, NOW);
    expect(r).toMatchObject({ status: "included", track: "hardware" });
  });

  it("flags quantum + hardware/software as crossover, but not ordinary multi-track roles", () => {
    expect(evaluate({ title: "New Grad Quantum Hardware Engineer" }).crossover).toBe(true);
    expect(evaluate({ title: "New Grad Quantum Software Engineer" }).crossover).toBe(true);
    expect(evaluate({ title: "New Grad Electrical Engineer", descriptionText: "Design qubit control electronics." }).crossover).toBe(true);
    expect(evaluate({ title: "New Grad Embedded Software Engineer" }).crossover).toBe(false);
    expect(evaluate({ title: "Quantitative Analytics Associate Graduate" }).crossover).toBe(false);
  });
});
