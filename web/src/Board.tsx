import { useQuery } from "@tanstack/react-query";
import { BOARD_STATUSES, boardSchema, packetListSchema } from "../../src/server/schemas.js";
import { getJson, useTracks } from "./api.js";
import { formatDate, statusLabel } from "./format.js";
import { linkTo } from "./nav.js";
import { StatusSelect } from "./StatusSelect.js";

export function Board() {
  const tracks = useTracks();
  const board = useQuery({ queryKey: ["board"], queryFn: () => getJson("/api/board", boardSchema) });
  const packets = useQuery({ queryKey: ["packets"], queryFn: () => getJson("/api/packets", packetListSchema) });
  const packetOf = (id: string) => packets.data?.packets.find((p) => p.id === id);
  if (board.isPending) return <p className="muted">Loading…</p>;
  if (board.error) return <p className="error">Can't load the board: {board.error.message}</p>;
  const rows = board.data.rows;
  return (
    <section>
      {rows.length === 0 ? (
        <p className="empty muted">
          Nothing on the board yet. Set a posting to Shortlisted in Rankings (or add one with Add posting) and it shows up here, where you can tailor its packet.
        </p>
      ) : (
        <p className="muted">
          {rows.length} {rows.length === 1 ? "posting" : "postings"} past "new". Set a status from Rankings or from a card; new and skipped postings stay in Rankings.
        </p>
      )}
      <div className="board">
        {BOARD_STATUSES.map((status) => {
          const cards = rows.filter((r) => r.status === status);
          return (
            <div key={status} className="column">
              <h3>
                {statusLabel(status)} <span className="muted">{cards.length}</span>
              </h3>
              {cards.map((r) => (
                <article key={r.id} className={`card${r.closedAt ? " closed" : ""}`}>
                  <strong>{r.company}</strong>
                  <a href={r.applyUrl} target="_blank" rel="noopener noreferrer">
                    {r.title}
                  </a>
                  <span className="muted small">
                    {[r.fit !== null ? `Fit ${r.fit}` : null, r.track ? tracks.label(r.track) : null, `since ${formatDate(r.updatedAt)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {r.closedAt && <span className="badge closed">Closed {formatDate(r.closedAt)}</span>}
                  <PacketLink id={r.id} packet={packetOf(r.id)} />
                  <StatusSelect id={r.id} status={r.status} label={`${r.company} — ${r.title}`} />
                </article>
              ))}
              {cards.length === 0 && <p className="muted small">None</p>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PacketLink({ id, packet }: { id: string; packet: ReturnType<typeof packetListSchema.parse>["packets"][number] | undefined }) {
  const href = `/packet/${id}`;
  return (
    <span className="small">
      <a href={href} onClick={linkTo(href)}>
        {packet?.hasPacket ? "Packet" : packet?.hasDraft ? "Failed draft" : "Tailor"} →
      </a>{" "}
      {packet?.handEdited && <span className="badge">Hand-edited, not verified</span>}
      {packet && packet.warnings > 0 && <span className="badge">{packet.warnings === 1 ? "1 warning" : `${packet.warnings} warnings`}</span>}
      {packet?.hasPacket && packet.hasDraft && <span className="badge">Last re-tailor failed</span>}
    </span>
  );
}
