import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, registerScreen, ui } from "./runtime";

const {
  Button,
  ConfirmButton,
  Empty,
  ErrorNote,
  Loading,
  Page,
  PageSubtitle,
  Row,
  SectionHeading,
  StatusBadge,
  Table,
  Toolbar,
  Warning,
  formatDate,
  muted,
} = ui;
const { useListState, listQueryString, Pagination, PAGINATION_THRESHOLD } =
  listUi;

/**
 * Deleted records: undo, and the thing that is not undo.
 *
 * The screen exists to make one distinction impossible to miss, because the
 * whole design rests on it. **Delete** is the everyday mistake — the contact
 * deleted at five on a Friday — and it is undone here, for thirty days.
 * **Erase** is somebody exercising their right to be forgotten, it happens on
 * the privacy screen, it is immediate, and it is final. A business that
 * confuses the two either loses a customer record it needed or tells a person
 * their data is gone while a copy of it waits here for a month.
 *
 * So the page says which is which in words, offers Restore and never offers
 * Erase, and points at the screen that does.
 */

interface Deletion {
  id: string;
  entity: string;
  entityId: string;
  label: string | null;
  state: "deleted" | "restored" | "purged" | "erased" | string;
  deletedAt: string;
  deletedBy: string | null;
  expiresAt: string;
  restoredAt: string | null;
  purgedAt: string | null;
  purgedFor: string | null;
  canRestore: boolean;
}

/** The word the badge shows for each of the four things that can have happened. */
const STATES: Record<string, string> = {
  deleted: "can be restored",
  restored: "restored",
  purged: "purged",
  erased: "erased on request",
};

/** How much of the window is left, in the words somebody would use. */
function remaining(expiresAt: string): string {
  const days = Math.ceil(
    (new Date(expiresAt).getTime() - Date.now()) / 86_400_000,
  );
  if (days <= 0) return "overdue";
  return days === 1 ? "1 day left" : `${days} days left`;
}

function DeletedRecords() {
  const client = useQueryClient();
  const [said, setSaid] = useState<string | null>(null);

  /*
   * A page at a time, with the total and the overdue count from the whole bin.
   * It was the newest two hundred, so a bulk delete of three hundred left a
   * hundred nobody could reach to restore.
   */
  const state = useListState({ sort: "deletedAt", order: "desc" });
  const query = listQueryString(state, true);
  const bin = useQuery({
    queryKey: ["crm-trash", query],
    queryFn: () =>
      api<{
        deleted: Deletion[];
        overdue: number;
        windowDays: number;
        total: number;
      }>(`/api/crm/trash?${query}`),
    placeholderData: (previous) => previous,
  });

  const restore = useMutation({
    mutationFn: (id: string) =>
      api<{ restored: string; entity: string }>(
        `/api/crm/trash/${id}/restore`,
        { method: "POST", body: JSON.stringify({}) },
      ),
    onSuccess: (result) => {
      setSaid(`That ${result.entity} is back, with everything attached to it.`);
      void client.invalidateQueries({ queryKey: ["crm-trash"] });
      // The lists it disappeared from have it again.
      void client.invalidateQueries({ queryKey: ["contacts"] });
      void client.invalidateQueries({ queryKey: ["companies"] });
      void client.invalidateQueries({ queryKey: ["deals"] });
      void client.invalidateQueries({ queryKey: ["tasks"] });
    },
    // The route's own sentence. `message` on a refused request is the
    // request line ("POST /api/... failed"), which reached the screen.
    onError: (error: Error & { serverMessage?: string }) =>
      setSaid(error.serverMessage ?? "That did not work. Try again."),
  });

  if (bin.isLoading) return <Loading />;
  if (bin.error) return <ErrorNote error={bin.error} />;

  const rows = bin.data?.deleted ?? [];
  const days = bin.data?.windowDays ?? 30;
  const overdue = bin.data?.overdue ?? 0;
  const total = bin.data?.total ?? 0;

  return (
    <Page>
      <SectionHeading>Deleted records</SectionHeading>
      <PageSubtitle>
        A deleted contact, company, deal or task can be brought back for {days}{" "}
        days, with its notes, calls, follow-ups and tags. After that the copy is
        purged and there is nothing left to bring back. Erasing somebody who has
        asked to be forgotten is a different thing and is done under Settings →
        Privacy: it takes effect at once, it takes this copy with it, and it
        cannot be undone.
      </PageSubtitle>

      {/* Written out rather than handed to `ErrorNote`, which reads its
          sentence off an error object's `serverMessage` and has none to read
          on a hand-made `Error`. The warning that this business is holding
          records it promised to destroy was reaching the screen as "Something
          went wrong. Try again." */}
      {overdue > 0 ? (
        <Warning>
          {overdue} record{overdue === 1 ? " is" : "s are"} past the {days}-day
          deletion date and still here. The purge is not running — until it
          does, this business is keeping copies it has promised to destroy.
        </Warning>
      ) : null}

      {said ? <p>{said}</p> : null}

      {total === 0 ? (
        <Empty title="Nothing has been deleted">
          Deleting a contact, company, deal or task puts it here first.
        </Empty>
      ) : (
        <Table headers={["What", "Deleted", "Status", ""]}>
          {rows.map((row) => (
            <Row key={row.id}>
              <td>
                {row.label ? (
                  <strong>{row.label}</strong>
                ) : (
                  <span style={muted}>No longer named</span>
                )}
                <div style={muted}>{row.entity}</div>
              </td>
              <td>
                {formatDate(row.deletedAt)}
                <div style={muted}>
                  {row.state === "deleted"
                    ? remaining(row.expiresAt)
                    : row.state === "restored"
                      ? `restored ${formatDate(row.restoredAt ?? "")}`
                      : `${row.purgedFor === "erasure" ? "erased" : "purged"} ${formatDate(row.purgedAt ?? "")}`}
                </div>
              </td>
              <td>
                <StatusBadge status={STATES[row.state] ?? row.state} />
              </td>
              <td>
                {row.canRestore ? (
                  <ConfirmButton
                    title="Restore this record?"
                    message={`This ${row.entity} comes back with the notes, calls, follow-ups and tags that were deleted with it.`}
                    needs={{ crm: ["delete"] }}
                    onConfirm={() => restore.mutate(row.id)}
                  >
                    Restore
                  </ConfirmButton>
                ) : (
                  <span style={muted}>—</span>
                )}
              </td>
            </Row>
          ))}
        </Table>
      )}
      {total > PAGINATION_THRESHOLD ? (
        <Pagination state={state} total={total} />
      ) : null}

      <p style={muted}>
        Who deleted each record, and who brought it back, is kept with the
        deletion. What was deleted is not kept a moment longer than the {days}{" "}
        days.
      </p>
      <Toolbar>
        <Button
          onClick={() =>
            void client.invalidateQueries({ queryKey: ["crm-trash"] })
          }
        >
          Refresh
        </Button>
      </Toolbar>
    </Page>
  );
}

registerScreen("crm-trash", DeletedRecords);
