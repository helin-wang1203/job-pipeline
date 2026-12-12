import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  bankCheckSchema,
  bankHashSchema,
  bankSaveResponseSchema,
  bankViewSchema,
  type BankCheck,
  type BankEdit,
  type BankView,
} from "../../src/server/schemas.js";
import { getJson, sendJson, useTracks } from "./api.js";
import { MOD, useShortcut } from "./keys.js";
import { useUnsavedGuard } from "./nav.js";
import { NotPushed } from "./NotPushed.js";

type Section = "education" | "experience" | "projects";
type BulletEdit = BankEdit["experience"][number]["bullets"][number];
type Ctx = {
  draft: BankEdit;
  change: (fn: (d: BankEdit) => void) => void;
  errorsAt: (path: (string | number)[]) => string[];
  check: BankCheck | null;
  citations: BankView["citations"];
};

const PREFIX: Record<Section, string> = { education: "edu-", experience: "exp-", projects: "proj-" };
const SECTION_LABELS: Record<Section, string> = { education: "Education", experience: "Experience", projects: "Projects" };

/**
 * A form over profile/experience_bank.yaml. Nothing is written until Save, and only what the owner
 * typed: no suggestions from postings or scores ever reach this view (CLAUDE.md: the bank is never
 * edited to make a job fit).
 */
export function Bank() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["bank"], queryFn: () => getJson("/api/bank", bankViewSchema) });
  // The changed-on-disk poll asks only for the file's hash; the full view (parsed bank plus a scan
  // of out/ for citations) is fetched again only when the hash differs.
  const hashQuery = useQuery({ queryKey: ["bank-hash"], queryFn: () => getJson("/api/bank/hash", bankHashSchema), refetchInterval: 5000 });
  const [base, setBase] = useState<BankView | null>(null);
  const [draft, setDraft] = useState<BankEdit | null>(null);
  const [check, setCheck] = useState<BankCheck | null>(null);
  const [saved, setSaved] = useState<BankCheck | null>(null);
  const dirty = draft !== null && base !== null && JSON.stringify(draft) !== JSON.stringify(base.bank);
  useUnsavedGuard(dirty);

  // Take the file as loaded, or as changed on disk while nothing here is unsaved.
  const data = query.data;
  useEffect(() => {
    if (!data || (base && data.fileHash === base.fileHash)) return;
    if (!base || !dirty) {
      setBase(data);
      setDraft(structuredClone(data.bank));
    }
  }, [data, base, dirty]);
  const diskHash = hashQuery.data?.fileHash ?? null;
  useEffect(() => {
    if (diskHash && data && diskHash !== data.fileHash) void queryClient.invalidateQueries({ queryKey: ["bank"] });
  }, [diskHash, data, queryClient]);
  const changedOnDisk = Boolean(data && base && data.fileHash !== base.fileHash);
  const reload = () => {
    if (!data) return;
    setBase(data);
    setDraft(structuredClone(data.bank));
    setCheck(null);
  };

  // Check the draft as it changes: errors, the tailoring self-check, and what a save would change.
  const seq = useRef(0);
  // The draft the shown check was made for; any newer draft is unchecked, so Save waits for its check.
  const checkedFor = useRef<BankEdit | null>(null);
  useEffect(() => {
    if (!draft || !dirty) {
      setCheck(null);
      return;
    }
    const n = ++seq.current;
    const timer = setTimeout(() => {
      sendJson("POST", "/api/bank/check", draft, bankCheckSchema).then(
        (c) => n === seq.current && ((checkedFor.current = draft), setCheck(c)),
        (err: Error) => n === seq.current && ((checkedFor.current = draft), setCheck({ errors: [{ path: [], message: err.message }], selfCheck: [], hashChanged: false, chunksChanged: false, newIds: [] })),
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [draft, dirty]);

  const save = useMutation({
    mutationFn: () => sendJson("PUT", "/api/bank", { baseFileHash: base!.fileHash, bank: draft }, bankSaveResponseSchema),
    onSuccess: async (result) => {
      setSaved(result);
      const fresh = await queryClient.fetchQuery({ queryKey: ["bank"], queryFn: () => getJson("/api/bank", bankViewSchema) });
      setBase(fresh);
      setDraft(structuredClone(fresh.bank));
      setCheck(null);
      void queryClient.invalidateQueries({ queryKey: ["bank-hash"] });
      void queryClient.invalidateQueries({ queryKey: ["git-status"] });
      void queryClient.invalidateQueries({ queryKey: ["rankings"] });
      void queryClient.invalidateQueries({ queryKey: ["health"] });
    },
  });

  // ⌘S saves; set below, once the page knows whether it can.
  const saveKey = useRef(() => {});
  useShortcut("s", () => saveKey.current());

  if (query.error && !base) return <p className="error">{query.error.message}</p>;
  if (!draft || !base) return <p className="muted">Loading…</p>;

  const change = (fn: (d: BankEdit) => void) => {
    setSaved(null);
    setDraft((d) => {
      const next = structuredClone(d!);
      fn(next);
      return next;
    });
  };
  const errors = check?.errors ?? [];
  const ctx: Ctx = {
    draft,
    change,
    errorsAt: (path) => errors.filter((e) => e.path.join(".") === path.join(".")).map((e) => e.message),
    check,
    citations: base.citations,
  };
  const pending = dirty && (check === null || checkedFor.current !== draft);
  // The file on disk stopped loading (a typo in an outside edit, say); the form keeps what it had.
  const diskError = query.error ? query.error.message : null;
  const canSave = dirty && !pending && errors.length === 0 && !save.isPending && !changedOnDisk && !diskError;
  saveKey.current = () => canSave && save.mutate();

  return (
    <section className="bank">
      <NotPushed />
      {diskError && (
        <p className="error">
          The bank file on disk doesn't load now, so saving is off until it does. Fix it in your editor; this form keeps your edits. ({diskError})
        </p>
      )}
      {changedOnDisk && (
        <p className="notice">
          The bank file changed on disk{dirty ? " while you have unsaved edits here" : ""}. Saving now would be refused.{" "}
          <button onClick={reload}>Reload{dirty ? " and discard my edits" : ""}</button>
        </p>
      )}

      <div className="bank-bar">
        <button onClick={() => save.mutate()} disabled={!canSave} title={`${MOD}S`}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
        <button onClick={reload} disabled={!dirty}>
          Discard changes
        </button>
        <span className="muted small">
          {!dirty ? "No unsaved changes." : pending ? "Checking…" : errors.length ? `${errors.length} problem${errors.length > 1 ? "s" : ""} to fix before saving.` : "Unsaved changes."} {MOD}S saves.
        </span>
      </div>
      {save.error && <p className="error">{save.error.message}</p>}
      {saved && <p className="muted">Saved. Commit and push <code>profile/experience_bank.yaml</code> for the daily run to use it.</p>}
      {dirty && check && !pending && errors.length === 0 && <Consequences check={check} />}
      {errors.length > 0 && (
        <ul className="error">
          {errors.map((e, i) => (
            <li key={i}>
              {e.path.length ? <>{describePath(e.path, draft)}: </> : null}
              {e.message}
            </li>
          ))}
        </ul>
      )}

      {/* Read-only while saving: the saved bank replaces the draft, with new bullets' ids filled in. */}
      <fieldset className="bank-fields" disabled={save.isPending}>
        <EntriesSection ctx={ctx} section="education" />
        <EntriesSection ctx={ctx} section="experience" />
        <EntriesSection ctx={ctx} section="projects" />
        <SkillsSection ctx={ctx} />
        <PublicationsSection ctx={ctx} />
      </fieldset>
    </section>
  );
}

function Consequences({ check }: { check: BankCheck }) {
  if (!check.hashChanged) return <p className="muted small">Only comments or formatting change; scores stay current.</p>;
  return (
    <div className="notice">
      <p>Saving changes the bank's content, so:</p>
      <ul>
        <li>
          Cached scores go stale. Rankings marks them ◷, and the daily run rescores its top picks; nothing rescores now. <code>score --backfill N</code>{" "}
          rescores more.
        </li>
        {check.chunksChanged && <li>This changes bullet text the ranker compares against; the ranker is off until you retrain it.</li>}
        <li>Packets made from the old bank get a stale-bank warning.</li>
        <li>New tailoring and checks use the new bank at once. The daily run uses it once you commit and push.</li>
      </ul>
    </div>
  );
}

function EntriesSection({ ctx, section }: { ctx: Ctx; section: Section }) {
  const entries = ctx.draft[section];
  const [slug, setSlug] = useState("");
  const add = () => {
    const id = PREFIX[section] + slug.trim();
    ctx.change((d) => {
      if (section === "education") d.education.push({ id, isNew: true, school: "", degree: "", dates: "", location: "", gpa: "", honors: [], coursework: [] });
      else if (section === "experience") d.experience.push({ id, isNew: true, org: "", role: "", dates: "", location: "", tracks: [], nda: false, bullets: [] });
      else d.projects.push({ id, isNew: true, name: "", dates: "", tracks: [], bullets: [] });
    });
    setSlug("");
  };
  return (
    <>
      <h2>{SECTION_LABELS[section]}</h2>
      {entries.length === 0 && <p className="muted small">None yet. Add one below with an id; then fill it in.</p>}
      {entries.map((e, i) => (
        // Keyed by id so a card keeps its state when moved; a repeated id (an error to fix) still gets its own.
        <EntryCard key={entries.slice(0, i).some((x) => x.id === e.id) ? `${e.id}#${i}` : e.id} ctx={ctx} section={section} index={i} />
      ))}
      <div className="add-entry">
        <label>
          New entry id: <code>{PREFIX[section]}</code>
          <input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="acme" aria-label={`New ${section} id`} />
        </label>
        <button onClick={add} disabled={!slug.trim()}>
          Add
        </button>
        <span className="muted small">Ids can't be changed later; packets cite them.</span>
      </div>
    </>
  );
}

function EntryCard({ ctx, section, index }: { ctx: Ctx; section: Section; index: number }) {
  const tracks = useTracks();
  const list = ctx.draft[section];
  const entry = list[index]!;
  const path = [section, index];
  const set = (field: string, value: unknown) =>
    ctx.change((d) => {
      (d[section][index] as Record<string, unknown>)[field] = value;
    });
  const move = (by: number) =>
    ctx.change((d) => {
      const items = d[section] as unknown[];
      const [item] = items.splice(index, 1);
      items.splice(index + by, 0, item);
    });
  const remove = () => {
    const ids = [entry.id, ...("bullets" in entry ? entry.bullets.flatMap((b) => (b.id ? [b.id] : [])) : [])];
    if (!confirmDelete(entry.id, ids, ctx.citations)) return;
    ctx.change((d) => void (d[section] as unknown[]).splice(index, 1));
  };
  const title =
    section === "education"
      ? (entry as BankEdit["education"][number]).school
      : section === "experience"
        ? `${(entry as BankEdit["experience"][number]).role}, ${(entry as BankEdit["experience"][number]).org}`
        : (entry as BankEdit["projects"][number]).name;
  const bullets = "bullets" in entry ? entry.bullets : null;
  const problems = ctx.check?.errors.filter((e) => e.path[0] === section && e.path[1] === index).length ?? 0;
  // Open when added (its fields are empty) and whenever it has something to fix.
  const [open, setOpen] = useState(title.replace(/[, ]/g, "") === "");
  useEffect(() => {
    if (problems > 0) setOpen(true);
  }, [problems]);

  return (
    <details className="entry-card" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <strong>{title.replace(/^, |, $/, "") || "(new entry)"}</strong> <span className="muted small">{entry.id}</span>
        {bullets && <span className="muted small"> · {bullets.length} bullets</span>}
        {problems > 0 && <span className="badge closed">{problems} to fix</span>}
      </summary>
      <div className="entry-tools">
        <button onClick={() => move(-1)} disabled={index === 0} aria-label="Move up">
          ↑
        </button>
        <button onClick={() => move(1)} disabled={index === list.length - 1} aria-label="Move down">
          ↓
        </button>
        <button onClick={remove}>Delete entry</button>
      </div>
      <Errors messages={ctx.errorsAt([...path, "id"])} />
      <div className="fields">
        {section === "education" && (
          <>
            <Text label="School" value={(entry as BankEdit["education"][number]).school} onChange={(v) => set("school", v)} errors={ctx.errorsAt([...path, "school"])} />
            <Text label="Degree" value={(entry as BankEdit["education"][number]).degree} onChange={(v) => set("degree", v)} errors={ctx.errorsAt([...path, "degree"])} />
          </>
        )}
        {section === "experience" && (
          <>
            <Text label="Role" value={(entry as BankEdit["experience"][number]).role} onChange={(v) => set("role", v)} errors={ctx.errorsAt([...path, "role"])} />
            <Text label="Organization" value={(entry as BankEdit["experience"][number]).org} onChange={(v) => set("org", v)} errors={ctx.errorsAt([...path, "org"])} />
          </>
        )}
        {section === "projects" && (
          <Text label="Name" value={(entry as BankEdit["projects"][number]).name} onChange={(v) => set("name", v)} errors={ctx.errorsAt([...path, "name"])} />
        )}
        <Text label={section === "projects" ? "Dates (optional)" : "Dates"} value={entry.dates} onChange={(v) => set("dates", v)} errors={ctx.errorsAt([...path, "dates"])} />
        {section !== "projects" && (
          <Text label="Location (optional)" value={(entry as { location: string }).location} onChange={(v) => set("location", v)} errors={ctx.errorsAt([...path, "location"])} />
        )}
        {section === "education" && (
          <>
            <Text label="GPA (optional)" value={(entry as BankEdit["education"][number]).gpa} onChange={(v) => set("gpa", v)} errors={ctx.errorsAt([...path, "gpa"])} />
            <Lines label="Honors" value={(entry as BankEdit["education"][number]).honors} onChange={(v) => set("honors", v)} />
            <Lines label="Coursework" value={(entry as BankEdit["education"][number]).coursework} onChange={(v) => set("coursework", v)} />
          </>
        )}
        {"tracks" in entry && (
          <fieldset className="tracks">
            <legend>Tracks</legend>
            {tracks.ids.map((t) => (
              <label key={t}>
                <input
                  type="checkbox"
                  checked={entry.tracks.includes(t)}
                  onChange={(e) => set("tracks", e.target.checked ? tracks.ids.filter((x) => x === t || entry.tracks.includes(x)) : entry.tracks.filter((x) => x !== t))}
                />{" "}
                {tracks.label(t)}
              </label>
            ))}
            <Errors messages={ctx.errorsAt([...path, "tracks"])} />
          </fieldset>
        )}
        {section === "experience" && (
          <div>
            <label>
              <input type="checkbox" checked={(entry as BankEdit["experience"][number]).nda} onChange={(e) => set("nda", e.target.checked)} /> Under NDA
            </label>
            {(entry as BankEdit["experience"][number]).nda && (
              <p className="notice small">
                This entry's bullet text is used exactly as written in resumes, cover letters, and screening answers, with no added methods, metrics, or
                results. Write each bullet as you'd want it to appear.
              </p>
            )}
          </div>
        )}
      </div>
      {bullets && <Bullets ctx={ctx} section={section as "experience" | "projects"} index={index} bullets={bullets} />}
    </details>
  );
}

function Bullets({ ctx, section, index, bullets }: { ctx: Ctx; section: "experience" | "projects"; index: number; bullets: BulletEdit[] }) {
  const set = (j: number, field: keyof BulletEdit, value: unknown) =>
    ctx.change((d) => {
      (d[section][index]!.bullets[j] as Record<string, unknown>)[field] = value;
    });
  const move = (j: number, by: number) =>
    ctx.change((d) => {
      const list = d[section][index]!.bullets;
      const [b] = list.splice(j, 1);
      list.splice(j + by, 0, b!);
    });
  const remove = (j: number) => {
    const id = bullets[j]!.id;
    if (id && !confirmDelete(id, [id], ctx.citations)) return;
    ctx.change((d) => void d[section][index]!.bullets.splice(j, 1));
  };
  return (
    <div className="bullets">
      <h4>Bullets</h4>
      {bullets.map((b, j) => {
        const path = [section, index, "bullets", j];
        const flags = ctx.check?.selfCheck.find((s) => s.path.join(".") === path.join("."))?.problems ?? [];
        const newId = ctx.check?.newIds.find((n) => n.path.join(".") === path.join("."))?.id;
        return (
          <div key={b.id ?? `new-${j}`} className="bullet">
            <div className="bullet-head">
              <span className="muted small">{b.id ?? (newId ? `new: will be ${newId}` : "new")}</span>
              <span>
                <button onClick={() => move(j, -1)} disabled={j === 0} aria-label="Move bullet up">
                  ↑
                </button>
                <button onClick={() => move(j, 1)} disabled={j === bullets.length - 1} aria-label="Move bullet down">
                  ↓
                </button>
                <button onClick={() => remove(j)}>Delete</button>
              </span>
            </div>
            <textarea value={b.text} rows={Math.max(2, Math.ceil(b.text.length / 100))} onChange={(e) => set(j, "text", e.target.value)} aria-label="Bullet text" />
            <Errors messages={[...ctx.errorsAt(path), ...ctx.errorsAt([...path, "text"])]} />
            <div className="bullet-lists">
              <Lines label="Skills" value={b.skills} onChange={(v) => set(j, "skills", v)} />
              <Lines label="Metrics (only real numbers)" value={b.metrics} onChange={(v) => set(j, "metrics", v)} />
            </div>
            {flags.length > 0 && (
              <p className="notice small">
                The tailoring check flags this bullet in your own words ({flags.join("; ")}). That means the check is wrong, not the bullet: the term lists
                in <code>config/tailoring.yaml</code> (<code>technology_terms</code>, <code>not_technology</code>, <code>abbreviations</code>) need a fix,
                and <code>pnpm test</code> fails until then. Saving is still allowed.
              </p>
            )}
          </div>
        );
      })}
      <button onClick={() => ctx.change((d) => void d[section][index]!.bullets.push({ id: null, text: "", skills: [], metrics: [] }))}>Add bullet</button>
    </div>
  );
}

function SkillsSection({ ctx }: { ctx: Ctx }) {
  const groups = ctx.draft.skills;
  return (
    <>
      <h2>Skills</h2>
      <div className="skills">
        {groups.map((g, k) => (
          <div key={k} className="skill-group">
            <Text
              label="Group"
              value={g.group}
              onChange={(v) => ctx.change((d) => void (d.skills[k]!.group = v))}
              errors={ctx.errorsAt(["skills", k, "group"])}
            />
            <Lines label="Items" value={g.items} onChange={(v) => ctx.change((d) => void (d.skills[k]!.items = v))} />
            <Errors messages={ctx.errorsAt(["skills", k, "items"])} />
            <button onClick={() => ctx.change((d) => void d.skills.splice(k, 1))}>Delete group</button>
          </div>
        ))}
      </div>
      <button onClick={() => ctx.change((d) => void d.skills.push({ group: "", items: [] }))}>Add group</button>
    </>
  );
}

/** Publications, presentations, and posters: each goes on the resume exactly as typed here. */
function PublicationsSection({ ctx }: { ctx: Ctx }) {
  const tracks = useTracks();
  const list = ctx.draft.publications;
  const [slug, setSlug] = useState("");
  const move = (i: number, by: number) =>
    ctx.change((d) => {
      const [item] = d.publications.splice(i, 1);
      d.publications.splice(i + by, 0, item!);
    });
  const remove = (i: number) => {
    const id = list[i]!.id;
    if (!confirmDelete(id, [id], ctx.citations)) return;
    ctx.change((d) => void d.publications.splice(i, 1));
  };
  return (
    <>
      <h2>Publications and presentations</h2>
      <p className="muted small">
        Optional. Write each one as the citation should read; it's listed on the resume exactly as written, on every track or only the ones you tick, where the
        track's template includes a <code>publications</code> section.
      </p>
      {list.map((p, i) => (
        <div key={list.slice(0, i).some((x) => x.id === p.id) ? `${p.id}#${i}` : p.id} className="bullet">
          <div className="bullet-head">
            <span className="muted small">{p.id}</span>
            <span>
              <button onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move publication up">
                ↑
              </button>
              <button onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="Move publication down">
                ↓
              </button>
              <button onClick={() => remove(i)}>Delete</button>
            </span>
          </div>
          <textarea
            value={p.text}
            rows={Math.max(2, Math.ceil(p.text.length / 100))}
            onChange={(e) => ctx.change((d) => void (d.publications[i]!.text = e.target.value))}
            aria-label="Citation"
          />
          <Errors messages={[...ctx.errorsAt(["publications", i, "id"]), ...ctx.errorsAt(["publications", i, "text"])]} />
          <fieldset className="tracks">
            <legend>Only on these tracks (none ticked: all)</legend>
            {tracks.ids.map((t) => (
              <label key={t}>
                <input
                  type="checkbox"
                  checked={p.tracks.includes(t)}
                  onChange={(e) =>
                    ctx.change((d) => {
                      const now = d.publications[i]!;
                      now.tracks = e.target.checked ? tracks.ids.filter((x) => x === t || now.tracks.includes(x)) : now.tracks.filter((x) => x !== t);
                    })
                  }
                />{" "}
                {tracks.label(t)}
              </label>
            ))}
            <Errors messages={ctx.errorsAt(["publications", i, "tracks"])} />
          </fieldset>
        </div>
      ))}
      <div className="add-entry">
        <label>
          New publication id: <code>pub-</code>
          <input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="thesis" aria-label="New publication id" />
        </label>
        <button
          onClick={() => {
            ctx.change((d) => void d.publications.push({ id: `pub-${slug.trim()}`, isNew: true, text: "", tracks: [] }));
            setSlug("");
          }}
          disabled={!slug.trim()}
        >
          Add
        </button>
      </div>
    </>
  );
}

function Text({ label, value, onChange, errors }: { label: string; value: string; onChange: (v: string) => void; errors: string[] }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input value={value} onChange={(e) => onChange(e.target.value)} />
      <Errors messages={errors} />
    </label>
  );
}

/** A list edited as one item per line. The text is kept as typed, so a blank line being typed doesn't vanish. */
function Lines({ label, value, onChange }: { label: string; value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join("\n"));
  const parse = (t: string) => t.split("\n").map((s) => s.trim()).filter(Boolean);
  // Follow the value when it changes from outside (a reload, a discard).
  useEffect(() => {
    setText((t) => (JSON.stringify(parse(t)) === JSON.stringify(value) ? t : value.join("\n")));
  }, [value]);
  return (
    <label className="field">
      <span>
        {label} <span className="muted small">(one per line)</span>
      </span>
      <textarea
        value={text}
        rows={Math.max(2, text.split("\n").length)}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parse(e.target.value));
        }}
      />
    </label>
  );
}

function Errors({ messages }: { messages: string[] }): ReactNode {
  if (!messages.length) return null;
  return (
    <span className="error small">
      {messages.map((m, i) => (
        <span key={i}>{m} </span>
      ))}
    </span>
  );
}

/** Asks before deleting, naming the packets in out/ that cite the entry or bullet. */
function confirmDelete(what: string, ids: string[], citations: BankView["citations"]): boolean {
  const packets = new Map<string, string>();
  for (const id of ids) for (const p of citations[id] ?? []) packets.set(p.postingId, p.company ? `${p.company} — ${p.title}` : p.postingId.slice(0, 12));
  const note = packets.size
    ? `\n\nCited by ${packets.size} packet${packets.size > 1 ? "s" : ""} in out/:\n${[...packets.values()].map((n) => `• ${n}`).join("\n")}\nThose packets keep their text; their ids won't be reused.`
    : "";
  return confirm(`Delete ${what}? It's removed from the file when you save.${note}`);
}

function describePath(path: (string | number)[], draft: BankEdit): string {
  const [section, i, ...rest] = path;
  if (section === "skills") return `Skills, group ${Number(i) + 1}`;
  const entry = typeof section === "string" && section in draft ? (draft[section as Section | "publications"] as { id: string }[])[Number(i)] : undefined;
  const where = [entry?.id ?? `${section} ${Number(i) + 1}`];
  if (rest[0] === "bullets") where.push(`bullet ${Number(rest[1]) + 1}`, ...rest.slice(2).map(String));
  else where.push(...rest.map(String));
  return where.join(" › ");
}
