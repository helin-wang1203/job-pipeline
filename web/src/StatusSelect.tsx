import { useMutation, useQueryClient } from "@tanstack/react-query";
import { statusRequestSchema } from "../../src/server/schemas.js";
import { APPLICATION_STATUSES, type ApplicationStatus } from "../../src/types.js";
import { sendJson } from "./api.js";
import { statusLabel } from "./format.js";

/** Sets any status, as the CLI's database allows. Shows the new status at once; a refused change shows its error. */
export function StatusSelect({ id, status, label }: { id: string; status: ApplicationStatus | null; label: string }) {
  const queryClient = useQueryClient();
  const set = useMutation({
    mutationFn: (next: ApplicationStatus) => sendJson("PUT", `/api/postings/${id}/status`, { status: next }, statusRequestSchema),
    onSettled: () =>
      Promise.all([queryClient.invalidateQueries({ queryKey: ["rankings"] }), queryClient.invalidateQueries({ queryKey: ["board"] })]),
  });
  const shown = set.isPending ? set.variables : status;
  return (
    <span className="status-select" onClick={(e) => e.stopPropagation()}>
      <select value={shown ?? ""} onChange={(e) => set.mutate(e.target.value as ApplicationStatus)} aria-label={`Status of ${label}`}>
        {!shown && <option value="">—</option>}
        {APPLICATION_STATUSES.map((s) => (
          <option key={s} value={s}>
            {statusLabel(s)}
          </option>
        ))}
      </select>
      {set.error && (
        <span className="error small" role="alert">
          {" "}
          {set.error.message}
        </span>
      )}
    </span>
  );
}
