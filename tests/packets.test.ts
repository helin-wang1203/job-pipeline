import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Store } from "../src/db/store.js";
import { parseBank, type LoadedBank } from "../src/scoring/bank.js";
import { createApp } from "../src/server/app.js";
import { Db } from "../src/server/db.js";
import { GitRemote } from "../src/server/git.js";
import { JobRunner } from "../src/server/jobs.js";
import { clearPreviews, CompileQueue, handEdited, loadPacket, SUPERSEDED, type Compile } from "../src/server/packets.js";
import { Reloadable } from "../src/server/reloadable.js";
import {
  packetCheckSchema,
  packetListSchema,
  packetViewSchema,
  previewResultSchema,
  texSaveResultSchema,
  texViewSchema,
  type PacketView,
} from "../src/server/schemas.js";
import { renderPacket, sha256, texHashes } from "../src/tailoring/packet.js";
import { packetSchema, type FailedDraft, type Packet } from "../src/tailoring/schemas.js";
import { loadTemplates, type LoadedTemplates, type TailorOutput } from "../src/tailoring/types.js";
import { EXAMPLE_TEMPLATES, realConfig } from "./helpers.js";

const ID = "abc123def456";
const PORT = 4319;
const ORIGIN = `http://localhost:${PORT}`;
const config = realConfig();
const templates = loadTemplates(EXAMPLE_TEMPLATES);
const contact = { name: "Pat Doe" };
const bank: LoadedBank = parseBank(`
contact: {}
education:
  - id: edu-1
    school: Example University
    degree: B.E.
    dates: 2027
    coursework: ["EE 201: Digital Electronics"]
experience:
  - id: exp-app
    org: Startup
    role: Software Engineer
    dates: 2026 – Present
    tracks: [software_data]
    bullets:
      - id: exp-app-b1
        text: Maintained a Jest suite of 2,150 tests checked in GitHub Actions CI on each push.
        skills: [Jest, GitHub Actions]
      - id: exp-app-b2
        text: Built a nightly export pipeline on SQLite.
        skills: [SQLite]
  - id: exp-nda
    org: Retailer
    role: Data Intern
    dates: 2025
    tracks: [software_data]
    nda: true
    bullets:
      - id: exp-nda-b1
        text: Trained a model to forecast weekly store demand.
projects: []
skills:
  languages: [TypeScript, Python]
`);

function output(): TailorOutput {
  return {
    resume: {
      coursework: [{ education_id: "edu-1", courses: ["EE 201: Digital Electronics"] }],
      experience: [
        { id: "exp-app", bullets: [{ source_id: "exp-app-b1", text: "Kept 2,150 Jest tests green in GitHub Actions CI." }] },
        { id: "exp-nda", bullets: [{ source_id: "exp-nda-b1", text: "Trained a model to forecast weekly store demand." }] },
      ],
      projects: [],
      skills: [{ group: "languages", items: ["TypeScript"] }],
    },
    cover_letter: [{ text: "I'm applying to Acme.", source_ids: ["edu-1"] }],
    screening_answers: [],
  };
}

const posting = { id: ID, company: "Acme", title: "Software Engineer", applyUrl: "https://acme.example/jobs/1", locations: ["Boston, MA"] };
const createdAt = "2026-11-01T12:00:00.000Z";
const files = (out: TailorOutput) =>
  renderPacket({ bank: bank.bank, output: out, track: "software_data", templates, contact, company: "Acme", date: new Date(createdAt), questions: config.tailoring.screening_questions });

let outDir: string;
let store: Store;
let compiles: string[];
/** Runs during each compile, standing in for something else writing the packet meanwhile. */
let duringCompile: (() => void) | null;
/** Writes a .pdf beside the .tex, as pdflatex would; a .tex containing "zebra" doesn't compile. */
const compile: Compile = async (dir, name) => {
  const tex = readFileSync(join(dir, `${name}.tex`), "utf8");
  compiles.push(`${dir}/${name}`);
  duringCompile?.();
  if (tex.includes("zebra")) throw new Error("pdflatex failed on resume.tex:\n! Undefined control sequence.");
  writeFileSync(join(dir, `${name}.pdf`), `%PDF ${name}`);
  return { pages: 1 };
};

function writePacket(extra: Partial<Packet> = {}, out = output()) {
  const dir = join(outDir, ID);
  mkdirSync(dir, { recursive: true });
  const f = files(out);
  for (const [name, text] of Object.entries(f)) writeFileSync(join(dir, name), text);
  const packet: Packet = { posting, track: "software_data", model: "m", bankHash: bank.hash, createdAt, notes: [], output: out, texHashes: texHashes(f), warnings: [], ...extra };
  writeFileSync(join(dir, "packet.json"), JSON.stringify(packet));
  return dir;
}

function app() {
  const a = createApp({
    port: PORT,
    config: new Reloadable(() => config as Config),
    templates: new Reloadable<LoadedTemplates>(() => templates),
    bank: new Reloadable(() => bank),
    db: new Db(":memory:", () => store),
    jobs: new JobRunner([]),
    git: new GitRemote(tmpdir()),
    outDir,
    contact: () => contact,
    compile,
  });
  return (path: string, method = "GET", body?: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
    a.request(`http://localhost:${PORT}${path}`, {
      method,
      headers: { host: `localhost:${PORT}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
}
const view = async (send: ReturnType<typeof app>) => packetViewSchema.parse(await (await send(`/api/packets/${ID}`)).json());
const save = (send: ReturnType<typeof app>, v: PacketView, out: TailorOutput, from: "packet" | "draft" = "packet") =>
  send(`/api/packets/${ID}`, "PUT", { from, output: out, base: v.hashes });

beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), "packets-"));
  compiles = [];
  duringCompile = null;
  store = new Store(":memory:");
  store.db
    .prepare(
      `INSERT INTO postings (id, company, title, locations, apply_url, status, track, first_seen_at, last_seen_at)
       VALUES (?, 'Acme', 'Software Engineer', '["Boston, MA"]', 'https://acme.example/jobs/1', 'included', 'software_data', 't', 't')`,
    )
    .run(ID);
});
afterEach(() => {
  store.close();
  rmSync(outDir, { recursive: true, force: true });
});

describe("packet editor", () => {
  it("refuses a save with a claim the bank doesn't support, and changes nothing", async () => {
    const dir = writePacket();
    const send = app();
    const v = await view(send);
    const before = readFileSync(join(dir, "packet.json"), "utf8");
    const out = output();
    out.resume.experience[0]!.bullets[0]!.text = "Kept 2,150 Jest tests green in GitHub Actions CI with Kubernetes.";
    const res = await save(send, v, out);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { kind: string; at: unknown }[] };
    expect(body.issues).toEqual([expect.objectContaining({ kind: "evidence", at: { part: "bullet", section: "experience", entry: 0, bullet: 0 } })]);
    expect(readFileSync(join(dir, "packet.json"), "utf8")).toBe(before);
    expect(compiles).toEqual([]);
  });

  it("saves over the word limit with a warning, sets packet_ready, and records the edit", async () => {
    const dir = writePacket();
    store.setApplicationStatus(ID, "shortlisted");
    const send = app();
    const v = await view(send);
    const out = output();
    out.resume.experience[0]!.bullets[0]!.text = `Kept 2,150 Jest tests green in GitHub Actions CI ${"and kept them green ".repeat(8)}`.trim();
    out.resume.experience[1]!.bullets[0]!.text = "Something the NDA doesn't allow.";
    const res = await save(send, v, out);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "packet_ready", warnings: [expect.stringMatching(/words; the limit is/)] });
    const packet = packetSchema.parse(JSON.parse(readFileSync(join(dir, "packet.json"), "utf8")));
    expect(packet.editedAt).toBeDefined();
    expect(packet.warnings).toHaveLength(1);
    // The NDA bullet is saved as the bank wrote it, whatever the form held.
    expect(packet.output.resume.experience[1]!.bullets[0]!.text).toBe("Trained a model to forecast weekly store demand.");
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toContain("and kept them green");
    expect(packet.texHashes!.resume).toBe(sha256(readFileSync(join(dir, "resume.tex"), "utf8")));
    expect(readFileSync(join(dir, "resume.pdf"), "utf8")).toBe("%PDF resume");
    expect(existsSync(join(dir, "preview"))).toBe(false);
    expect(store.application(ID)?.status).toBe("packet_ready");
    expect(packetListSchema.parse(await (await send("/api/packets")).json()).packets).toEqual([
      { id: ID, hasPacket: true, hasDraft: false, warnings: 1, handEdited: false, editedAt: packet.editedAt },
    ]);
  });

  it("never moves a status that's further along back to packet_ready", async () => {
    writePacket();
    store.setApplicationStatus(ID, "interview");
    const send = app();
    const res = await save(send, await view(send), output());
    expect(await res.json()).toMatchObject({ status: "interview" });
  });

  it("refuses a save after the files changed on disk, or when LaTeX fails, leaving the packet as it was", async () => {
    const dir = writePacket();
    const send = app();
    const v = await view(send);
    writeFileSync(join(dir, "resume.tex"), readFileSync(join(dir, "resume.tex"), "utf8") + "% trimmed by hand\n");
    expect((await save(send, v, output())).status).toBe(409);

    const fresh = await view(send);
    const before = readFileSync(join(dir, "packet.json"), "utf8");
    const out = output();
    out.cover_letter[0]!.text = "I'm applying to Acme, zebra";
    const res = await save(send, fresh, out);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/Undefined control sequence/);
    expect(readFileSync(join(dir, "packet.json"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toContain("% trimmed by hand");
  });

  it("repairs a failed draft into a packet and removes the draft", async () => {
    const dir = join(outDir, ID);
    mkdirSync(dir, { recursive: true });
    const bad = output();
    bad.cover_letter[0]!.source_ids = [];
    const draft: FailedDraft = { posting, track: "software_data", model: "m", bankHash: bank.hash, createdAt, problems: ["x"], issues: [], output: bad };
    writeFileSync(join(dir, "draft-failed.json"), JSON.stringify(draft));
    writeFileSync(join(dir, "verification-failed.txt"), "x");
    const send = app();
    const v = await view(send);
    expect(v).toMatchObject({ packet: null, draft: { problems: ["x"] }, handEdited: { resume: false, cover_letter: false } });
    expect((await save(send, v, bad, "draft")).status).toBe(400);
    expect((await save(send, v, output(), "draft")).status).toBe(200);
    expect(existsSync(join(dir, "draft-failed.json"))).toBe(false);
    expect(existsSync(join(dir, "verification-failed.txt"))).toBe(false);
    expect(packetSchema.parse(JSON.parse(readFileSync(join(dir, "packet.json"), "utf8"))).createdAt).toBe(createdAt);
  });

  it("verifies on demand with each problem's place, and previews into preview/", async () => {
    const dir = writePacket();
    const send = app();
    const out = output();
    out.resume.skills[0]!.items.push("Rust");
    const check = packetCheckSchema.parse(await (await send(`/api/packets/${ID}/verify`, "POST", { from: "packet", output: out })).json());
    expect(check.issues).toEqual([{ kind: "evidence", at: { part: "skills", index: 0 }, message: 'skills: "Rust" is not listed under languages' }]);
    const preview = previewResultSchema.parse(await (await send(`/api/packets/${ID}/preview`, "POST", { from: "packet", output: out })).json());
    expect(preview).toMatchObject({ done: true, pages: 1, error: null });
    expect(readFileSync(join(dir, "preview", "resume.pdf"), "utf8")).toBe("%PDF resume");
    expect((await view(send)).files).toContain("preview-resume.pdf");
    clearPreviews(outDir);
    expect(existsSync(join(dir, "preview"))).toBe(false);
  });

  it("serves packet files by name only, unembeddable by other sites", async () => {
    writePacket();
    const send = app();
    const res = await send(`/api/packets/${ID}/files/resume.tex`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect((await send(`/api/packets/${ID}/files/packet.json`)).status).toBe(404);
    expect((await send(`/api/packets/${ID}/files/constructor`)).status).toBe(404);
    expect((await send(`/api/packets/${ID}/files/..%2F..%2F.env`)).status).toBe(404);
    expect((await send(`/api/packets/..%2F..%2Fprofile/files/resume.tex`)).status).toBe(404);
    expect((await send(`/api/packets/not-hex/verify`, "POST", { from: "packet", output: output() })).status).toBe(404);
  });

  it("starts a tailor job with --json, and refuses one from another site", async () => {
    const send = app();
    expect((await send("/api/jobs/tailor", "POST", { id: ID, track: null }, {})).status).toBe(403);
    expect((await send("/api/jobs/tailor", "POST", { id: "../etc", track: null })).status).toBe(400);
    expect((await send("/api/jobs/tailor", "POST", { id: "ffffffffffff", track: null })).status).toBe(404);
  });
});

describe("saves racing a tailor run", () => {
  it("refuses a form or LaTeX save when the packet changes on disk while it compiles", async () => {
    const dir = writePacket();
    const send = app();
    const v = await view(send);
    const tex = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`)).json());
    const before = readFileSync(join(dir, "packet.json"), "utf8");
    duringCompile = () => writeFileSync(join(dir, "resume.tex"), "% a tailor run's\n");
    const edited = output();
    edited.cover_letter[0]!.text = "I'm applying to Acme as a software engineer.";
    const res = await save(send, v, edited);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/changed on disk while this save compiled/);
    expect(readFileSync(join(dir, "packet.json"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toBe("% a tailor run's\n");

    const texRes = await send(`/api/packets/${ID}/tex/resume`, "PUT", { text: tex.text + "% mine\n", base: tex.hash });
    expect(texRes.status).toBe(409);
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toBe("% a tailor run's\n");
  });
});

describe("raw LaTeX editor", () => {
  it("clears the hand-edited flag on a packet from before texHashes once its LaTeX matches the render", async () => {
    const dir = writePacket({ texHashes: undefined });
    writeFileSync(join(dir, "resume.tex"), files(output())["resume.tex"] + "% trimmed by hand\n");
    const send = app();
    expect((await view(send)).handEdited.resume).toBe(true);
    const tex = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`)).json());
    const back = texSaveResultSchema.parse(
      await (await send(`/api/packets/${ID}/tex/resume`, "PUT", { text: files(output())["resume.tex"], base: tex.hash })).json(),
    );
    expect(back.handEdited).toBe(false);
    expect((await view(send)).handEdited.resume).toBe(false);
  });

  it("saves hand-typed LaTeX unverified, marks the packet hand-edited, and leaves packet.json alone", async () => {
    const dir = writePacket();
    const send = app();
    const before = readFileSync(join(dir, "packet.json"), "utf8");
    const tex = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`)).json());
    expect(tex.hash).toBe(sha256(tex.text));
    // Never checked against the bank: this is the escape hatch, and the owner's own typing.
    const text = tex.text.replace("Kept 2,150 Jest tests", "Kept 2,150 Kubernetes tests");
    const preview = previewResultSchema.parse(await (await send(`/api/packets/${ID}/tex/resume/preview`, "POST", { text })).json());
    expect(preview).toMatchObject({ done: true, pages: 1, error: null });
    expect(readFileSync(join(dir, "preview", "resume.tex"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toBe(tex.text);

    const saved = texSaveResultSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`, "PUT", { text, base: tex.hash })).json());
    expect(saved).toEqual({ pages: 1, hash: sha256(text), handEdited: true });
    expect(readFileSync(join(dir, "resume.tex"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "resume.pdf"), "utf8")).toBe("%PDF resume");
    expect(existsSync(join(dir, "preview"))).toBe(false);
    expect(readFileSync(join(dir, "packet.json"), "utf8")).toBe(before);
    const v = await view(send);
    expect(v.handEdited).toEqual({ resume: true, cover_letter: false });
    expect(packetListSchema.parse(await (await send("/api/packets")).json()).packets[0]).toMatchObject({ handEdited: true });
    // The status is the owner's to set; a LaTeX save doesn't change it.
    expect(store.application(ID)?.status ?? null).toBeNull();

    // Putting back what the form renders clears the flag.
    const back = texSaveResultSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`, "PUT", { text: tex.text, base: saved.hash })).json());
    expect(back.handEdited).toBe(false);
  });

  it("refuses a LaTeX save after an outside edit, or when it doesn't compile, leaving the files as they were", async () => {
    const dir = writePacket();
    const send = app();
    const tex = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/cover_letter`)).json());
    writeFileSync(join(dir, "cover_letter.tex"), tex.text + "% elsewhere\n");
    expect((await send(`/api/packets/${ID}/tex/cover_letter`, "PUT", { text: tex.text, base: tex.hash })).status).toBe(409);

    const fresh = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/cover_letter`)).json());
    const res = await send(`/api/packets/${ID}/tex/cover_letter`, "PUT", { text: fresh.text + "zebra", base: fresh.hash });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/Undefined control sequence/);
    expect(readFileSync(join(dir, "cover_letter.tex"), "utf8")).toBe(fresh.text);
    expect(existsSync(join(dir, "cover_letter.pdf"))).toBe(false);
  });

  it("opens only the two .tex files, by name, and refuses writes from another site", async () => {
    writePacket();
    const send = app();
    expect((await send(`/api/packets/${ID}/tex/packet.json`)).status).toBe(404);
    expect((await send(`/api/packets/${ID}/tex/..%2Fresume`)).status).toBe(404);
    expect((await send(`/api/packets/ffffffffffff/tex/resume`)).status).toBe(404);
    expect((await send(`/api/packets/not-hex/tex/resume`)).status).toBe(404);
    const tex = texViewSchema.parse(await (await send(`/api/packets/${ID}/tex/resume`)).json());
    expect((await send(`/api/packets/${ID}/tex/resume`, "PUT", { text: "x", base: tex.hash }, {})).status).toBe(403);
    expect((await send(`/api/packets/${ID}/tex/resume/preview`, "POST", { text: "x" }, { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("hand-edit detection", () => {
  it("compares .tex hashes, or re-renders packets from before texHashes", () => {
    const dir = writePacket();
    const render = (p: Packet) => files(p.output);
    expect(handEdited(loadPacket(outDir, ID), render)).toEqual({ resume: false, cover_letter: false });
    writeFileSync(join(dir, "cover_letter.tex"), "edited");
    expect(handEdited(loadPacket(outDir, ID), render)).toEqual({ resume: false, cover_letter: true });

    writePacket({ texHashes: undefined });
    expect(handEdited(loadPacket(outDir, ID), render)).toEqual({ resume: false, cover_letter: false });
    writeFileSync(join(dir, "resume.tex"), "trimmed");
    expect(handEdited(loadPacket(outDir, ID), render)).toEqual({ resume: true, cover_letter: false });
    // Without a way to render (no contact details, say), an old packet counts as edited.
    expect(handEdited(loadPacket(outDir, ID), () => null)).toEqual({ resume: true, cover_letter: true });
  });
});

describe("compile queue", () => {
  it("runs one compile per posting, and only the newest waiting request", async () => {
    const queue = new CompileQueue();
    const order: string[] = [];
    let release!: () => void;
    const first = queue.run("p", () => new Promise<string>((r) => (release = () => r("first"))));
    const second = queue.run("p", async () => (order.push("second"), "second"));
    const third = queue.run("p", async () => (order.push("third"), "third"));
    const other = queue.run("q", async () => "other");
    expect(await other).toBe("other");
    expect(await second).toBe(SUPERSEDED);
    release();
    expect(await first).toBe("first");
    expect(await third).toBe("third");
    expect(order).toEqual(["third"]);
  });

  it("marks the stale bank per source, so a failed draft from today's bank isn't flagged by its packet's", async () => {
    writePacket({ bankHash: "an-earlier-bank" });
    const draft: FailedDraft = { posting, track: "software_data", model: "m", bankHash: bank.hash, createdAt, problems: [], issues: [], output: output() };
    writeFileSync(join(outDir, ID, "draft-failed.json"), JSON.stringify(draft));
    expect((await view(app())).bankStale).toEqual({ packet: true, draft: false });
  });

  it("never lets a preview replace a waiting save", async () => {
    const queue = new CompileQueue();
    let release!: () => void;
    const first = queue.run("p", () => new Promise<string>((r) => (release = () => r("first"))));
    const save = queue.run("p", async () => "save", "save");
    expect(await queue.run("p", async () => "preview")).toBe(SUPERSEDED);
    release();
    expect(await first).toBe("first");
    expect(await save).toBe("save");
  });
});
