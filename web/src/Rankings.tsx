import { useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { postingDetailSchema, rankingsSchema, type RankingRowView } from "../../src/server/schemas.js";
import { getJson, useTracks } from "./api.js";
import { badges, formatDate, formatPay } from "./format.js";
import { linkTo } from "./nav.js";
import { StatusSelect } from "./StatusSelect.js";

type SortKey = "fit" | "company" | "title" | "track" | "pay" | "posted";
type Sort = { key: SortKey; desc: boolean };

const COLUMNS: { key: SortKey | null; label: string }[] = [
  { key: "fit", label: "Fit" },
  { key: "company", label: "Company" },
  { key: "title", label: "Title" },
  { key: "track", label: "Track" },
  { key: null, label: "Location" },
  { key: "pay", label: "Pay" },
  { key: "posted", label: "Posted" },
  { key: null, label: "Status" },
];

export function Rankings() {
  const tracks = useTracks();
  const [showClosed, setShowClosed] = useState(false);
  const [scoredOnly, setScoredOnly] = useState(false);
  const [track, setTrack] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>({ key: "fit", desc: true });
  const [openId, setOpenId] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["rankings", showClosed],
    queryFn: () => getJson(`/api/rankings${showClosed ? "?closed=1" : ""}`, rankingsSchema),
  });
  const data = query.data;
  const isStale = (r: RankingRowView) => Boolean(data?.bankHash && r.scoreBankHash && r.scoreBankHash !== data.bankHash);

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = search.trim().toLowerCase();
    const shown = data.rows.filter(
      (r) =>
        (!scoredOnly || r.score) &&
        (!track || r.track === track) &&
        (!needle || [r.company, r.title, ...r.locations].some((s) => s.toLowerCase().includes(needle))),
    );
    return shown.sort(compare(sort));
  }, [data, search, scoredOnly, track, sort]);

  if (query.isPending) return <p className="muted">Loading…</p>;
  if (query.error) return <p className="error">Can't load rankings: {query.error.message}</p>;

  const all = query.data.rows;
  const scored = all.filter((r) => r.score);
  const stale = scored.filter(isStale);
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key === "fit" || key === "pay" || key === "posted" }));

  return (
    <section>
      <div className="summary">
        <p>
          {all.length} {showClosed ? "postings" : "open postings"} · {all.length - scored.length} not scored
          {rows.length !== all.length && <> · {rows.length} shown</>}
        </p>
        {stale.length > 0 && (
          <p className="notice">
            <span aria-hidden>◷ </span>
            {stale.length} of {scored.length} scores are from an earlier bank
            {query.data.bankEditedAt && <>, last edited {formatDate(query.data.bankEditedAt)}</>}. The daily run rescores its top picks;{" "}
            <code>score --backfill N</code> scores more.
          </p>
        )}
        {!query.data.bankHash && <p className="notice">The experience bank didn't load, so stale scores can't be told apart. See Health.</p>}
      </div>

      <div className="controls">
        <input type="search" placeholder="Search company, title, location" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={track} onChange={(e) => setTrack(e.target.value)} aria-label="Track">
          <option value="">All tracks</option>
          {tracks.ids.map((t) => (
            <option key={t} value={t}>
              {tracks.label(t)}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={scoredOnly} onChange={(e) => setScoredOnly(e.target.checked)} /> Scored only
        </label>
        <label>
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed
        </label>
      </div>

      <div className="table-wrap">
        <table className="rankings">
          <thead>
            <tr>
              {COLUMNS.map((c, i) => (
                <th key={i} aria-sort={c.key && sort.key === c.key ? (sort.desc ? "descending" : "ascending") : undefined}>
                  {c.key ? (
                    <button className="sort" onClick={() => toggleSort(c.key!)}>
                      {c.label}
                      {sort.key === c.key && <span aria-hidden>{sort.desc ? " ↓" : " ↑"}</span>}
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.id}>
                <tr className={`row${r.closedAt ? " closed" : ""}${openId === r.id ? " open" : ""}`} onClick={() => setOpenId(openId === r.id ? null : r.id)}>
                  <td className="fit">
                    {r.score ? (
                      <>
                        {r.score.fit}
                        {isStale(r) && (
                          <span className="stale" title={`Scored ${formatDate(r.scoredAt)} against an earlier bank`}>
                            {" "}◷
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="muted">not scored</span>
                    )}
                  </td>
                  <td>{r.company}</td>
                  <td>
                    <button className="link" aria-expanded={openId === r.id}>
                      {r.title}
                    </button>
                    {r.score && (
                      <div className="muted small">
                        met {r.score.met.length} · missing {r.score.missing.length}
                      </div>
                    )}
                  </td>
                  <td className="track">{r.track ? tracks.label(r.track) : "—"}</td>
                  <td className="location">{r.locations.join("; ") || (r.remote ? "Remote" : "—")}</td>
                  <td className="num">{r.pay ? formatPay(r.pay) : "—"}</td>
                  <td className="num">{formatDate(r.postedAt)}</td>
                  <td className="badges">
                    <StatusSelect id={r.id} status={r.status} label={`${r.company} — ${r.title}`} />
                    <br />
                    {r.closedAt && <span className="badge closed">Closed</span>}
                    {badges(r).map((b) => (
                      <span key={b} className="badge">
                        {b}
                      </span>
                    ))}
                  </td>
                </tr>
                {openId === r.id && (
                  <tr className="detail-row">
                    <td colSpan={COLUMNS.length}>
                      <Detail row={r} stale={isStale(r)} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        {all.length === 0 ? (
          <p className="empty muted">
            {showClosed
              ? "No postings in the database yet."
              : "No open postings in the database yet."}{" "}
            Pull state on the Health page brings in the daily run's database, and Add posting adds one by its link.
          </p>
        ) : (
          rows.length === 0 && <p className="muted">No postings match these filters.</p>
        )}
      </div>
    </section>
  );
}

function Detail({ row, stale }: { row: RankingRowView; stale: boolean }) {
  const tracks = useTracks();
  const detail = useQuery({ queryKey: ["posting", row.id], queryFn: () => getJson(`/api/postings/${row.id}`, postingDetailSchema) });
  const s = row.score;
  return (
    <div className="detail">
      <p>
        <a href={row.applyUrl} target="_blank" rel="noopener noreferrer">
          Open the posting ↗
        </a>
        <span className="muted">
          {" "}· id {row.id.slice(0, 12)} · first seen {detail.data ? formatDate(detail.data.firstSeenAt) : "…"}
          {row.closedAt && <> · closed {formatDate(row.closedAt)}</>}
        </span>
      </p>
      <p>
        Status: <StatusSelect id={row.id} status={row.status} label={`${row.company} — ${row.title}`} />{" "}
        <a href={`/packet/${row.id}`} onClick={linkTo(`/packet/${row.id}`)}>
          Packet and tailoring →
        </a>
      </p>
      {s ? (
        <>
          <p>
            <strong>Fit {s.fit}</strong> · {tracks.label(s.track)} · scored {formatDate(row.scoredAt)}
            {stale && <span className="stale"> against an earlier bank</span>}
          </p>
          <p className="pitch">{s.one_line_pitch}</p>
          <div className="notes">
            <NoteList title="Met" items={s.met} />
            <NoteList title="Missing" items={s.missing} />
            <NoteList title="Red flags" items={s.red_flags} />
          </div>
        </>
      ) : (
        <p className="muted">Not scored. Only each run's top picks get an LLM score.</p>
      )}
      {detail.error && <p className="error">{detail.error.message}</p>}
      {detail.data && (
        <>
          <p className="muted small">
            Sources:{" "}
            {detail.data.sources.map((src, i) => (
              <Fragment key={i}>
                {i > 0 && ", "}
                <a href={src.sourceUrl} target="_blank" rel="noopener noreferrer">
                  {src.source}
                </a>
              </Fragment>
            ))}
          </p>
          {detail.data.description ? (
            <div className="description">{detail.data.description}</div>
          ) : (
            <p className="muted">No description; the source lists only the title.</p>
          )}
        </>
      )}
    </div>
  );
}

function NoteList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4>{title}</h4>
      <ul>
        {items.map((m, i) => (
          <li key={i}>{m}</li>
        ))}
      </ul>
    </div>
  );
}

/** By fit: scored rows by fit, then unscored rows by posted date. Other keys put missing values last. */
function compare(sort: Sort): (a: RankingRowView, b: RankingRowView) => number {
  const dir = sort.desc ? -1 : 1;
  const byPosted = (a: RankingRowView, b: RankingRowView) => nullsLast(a.postedAt, b.postedAt, -1);
  if (sort.key === "fit") {
    return (a, b) => {
      if (!a.score || !b.score) return a.score ? -1 : b.score ? 1 : byPosted(a, b);
      return (a.score.fit - b.score.fit) * dir || byPosted(a, b);
    };
  }
  const value: Record<Exclude<SortKey, "fit">, (r: RankingRowView) => string | number | null> = {
    company: (r) => r.company.toLowerCase(),
    title: (r) => r.title.toLowerCase(),
    track: (r) => r.track,
    pay: (r) => r.pay?.max ?? null,
    posted: (r) => r.postedAt,
  };
  const get = value[sort.key];
  return (a, b) => nullsLast(get(a), get(b), dir) || byPosted(a, b);
}

function nullsLast(a: string | number | null, b: string | number | null, dir: number): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a < b ? -1 : 1) * dir;
}
