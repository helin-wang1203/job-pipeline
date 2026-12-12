import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A bank with nothing in it. Only its owner fills it in (by hand or in the app's Bank view);
 * the worked example is profile.example/experience_bank.yaml.
 */
export const EMPTY_BANK = `# Your experience bank: the one source every tailored resume, cover letter, and
# screening answer is built from. Write it yourself, from what you actually
# did; the pipeline never adds to it. Edit it here or in the app's Bank view
# (pnpm run app). A filled-in example is profile.example/experience_bank.yaml.
#
# Ids are permanent once a packet cites them. Entry ids start with edu-, exp-,
# proj-, or pub-; a bullet's id is its entry's id plus -b and a number, and a
# deleted bullet's number is never reused. \`tracks\` are ids from config/tracks.yaml.
contact: {} # your contact details come from CONTACT_* in .env, never from this file

# education:
#   - id: edu-school
#     school: ""
#     degree: ""
#     dates: ""
#     location: ""        # optional
#     gpa: ""             # optional
#     honors: []
#     coursework: []
education: []

# experience:
#   - id: exp-org
#     org: ""
#     role: ""
#     dates: ""
#     location: ""        # optional
#     tracks: []
#     nda: false          # true: bullets are used exactly as written
#     bullets:
#       - id: exp-org-b1
#         text: ""
#         skills: []
#         metrics: []     # only real numbers
experience: []

# projects:
#   - id: proj-name
#     name: ""
#     dates: ""           # optional
#     tracks: []
#     bullets: []
projects: []

# skills:                 # group names are yours to choose
#   languages: []
#   tools: []
skills: {}

# publications:
#   - id: pub-name
#     text: ""            # the citation as it should read
#     tracks: []          # empty: every track
publications: []
`;

export type InitResult = { created: string[]; kept: string[] };

/** A starter's files and where each goes. */
export const STARTER_FILES: [string, string][] = [
  ["tracks.yaml", join("config", "tracks.yaml")],
  ["watchlist.yaml", join("config", "watchlist.yaml")],
  ["templates-tracks.yaml", join("profile", "templates", "tracks.yaml")],
];

/** The starter sets in starters/, by folder name. */
export function starterNames(root = "."): string[] {
  const dir = join(root, "starters");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/**
 * Sets up a copy's personal files from the examples: config/, profile/templates/, an empty
 * experience bank, profile/labels/, and .env. A file that exists is never touched, so running it
 * again is safe, and it only fills in what a later version added.
 */
export function runInit(root = ".", opts: { starter?: string } = {}): InitResult {
  const created: string[] = [];
  const kept: string[] = [];
  const at = (...parts: string[]) => join(root, ...parts);
  const put = (rel: string, write: (path: string) => void) => {
    if (existsSync(at(rel))) return void kept.push(rel);
    write(at(rel));
    created.push(rel);
  };
  const copyDir = (from: string, to: string) => {
    if (!existsSync(at(from))) throw new Error(`${from}/ is missing; run init from the repository's root`);
    mkdirSync(at(to), { recursive: true });
    for (const name of readdirSync(at(from)).sort()) put(join(to, name), (path) => copyFileSync(at(from, name), path));
  };

  // A starter set (starters/<name>/) stands in for the example tracks, watchlist, and per-track resume structure.
  if (opts.starter !== undefined) {
    const names = starterNames(root);
    if (!names.includes(opts.starter)) throw new Error(`No starter named "${opts.starter}". Available: ${names.join(", ") || "none"}`);
    mkdirSync(at("config"), { recursive: true });
    mkdirSync(at("profile", "templates"), { recursive: true });
    for (const [from, to] of STARTER_FILES) put(to, (path) => copyFileSync(at("starters", opts.starter!, from), path));
  }
  copyDir("config.example", "config");
  copyDir(join("profile.example", "templates"), join("profile", "templates"));
  put(join("profile", "experience_bank.yaml"), (path) => writeFileSync(path, EMPTY_BANK));
  mkdirSync(at("profile", "labels"), { recursive: true });
  put(join("profile", "labels", ".gitkeep"), (path) => writeFileSync(path, ""));
  if (existsSync(at(".env.example"))) put(".env", (path) => copyFileSync(at(".env.example"), path));
  return { created, kept };
}

export const NEXT_STEPS = `Next:
  1. config/profile.yaml    say who you are and what you're looking for
  2. config/tracks.yaml     define your tracks (the defaults are software, hardware, and quantum;
                            \`init --starter <name>\` starts from another field: see starters/README.md)
  3. config/watchlist.yaml  list companies to watch; check them with: pnpm run pipeline check-watchlist
  4. pnpm run app           fill in your experience bank in the Bank view (or edit profile/experience_bank.yaml)
  5. pnpm run pipeline doctor   see what's set up and what each missing piece would add
The sample bank and profile describe a fictional student; nothing of theirs should stay in your copy.`;
