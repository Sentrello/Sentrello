import { useMutation } from "@tanstack/react-query";
import { api, may, ui } from "./runtime";

const { ErrorNote, muted, MenuItem, REFUSED } = ui;

/**
 * The receipt on a bill: attach, open, take off.
 *
 * The host's Money screen keeps its own copy of this for transactions — the
 * component was shared while both lived in one build, and the split leaves
 * each side with the one holder it actually serves. The bill receipt routes
 * live in this bundle, so the control that drives them does too.
 */
export function Receipt({
  id,
  has,
  onDone,
}: {
  id: string;
  has: boolean;
  onDone: () => void;
}) {
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      // No content-type header: FormData sets its own with the boundary, and
      // overriding it makes the body unparseable at the other end.
      const res = await fetch(`/api/bills/${id}/receipt`, {
        method: "POST",
        body: form,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const said =
          ((await res.json().catch(() => ({}))) as { error?: string }).error ??
          "That file could not be attached.";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
    },
    onSuccess: onDone,
  });

  const detach = useMutation({
    mutationFn: () => api(`/api/bills/${id}/receipt`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  /*
   * The reason a file was refused, said out loud.
   *
   * Both mutations build a sentence from the server's own `error` field — the
   * file is too large, the type is not allowed, the bill is on a closed period
   * — and neither was rendered anywhere. Reject a receipt and the label simply
   * flipped back to "Attach", so the only thing the screen said was that
   * nothing had happened, which is indistinguishable from not having pressed
   * it. Somebody trying to attach a photo of a receipt would try again with
   * the same file.
   */
  const failure = upload.error ?? detach.error;
  const allowed = may("bookkeeping", "update");

  if (has) {
    return (
      <span className="flex items-center gap-(--gap-toolbar)">
        <a
          className="text-xs underline"
          href={`/api/bills/${id}/receipt`}
          style={muted}
        >
          Receipt
        </a>
        {/* A photo attached to the wrong bill comes off it, not just gets
            replaced by another wrong file. */}
        <MenuItem
          needs={{ bookkeeping: ["update"] }}
          className="text-xs underline"
          style={muted}
          disabled={detach.isPending}
          onClick={() => detach.mutate()}
        >
          remove
        </MenuItem>
        {failure ? <ErrorNote error={failure} /> : null}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-(--gap-toolbar)">
      {/*
        A file input has no kit primitive to hang `needs` on, so it asks
        directly — the same way Core's compliance checkboxes do. Attaching a
        receipt writes to the bill, and this was open to anybody who could
        read one.
      */}
      <label
        className={allowed ? "cursor-pointer text-xs underline" : "text-xs"}
        style={muted}
        title={allowed ? undefined : REFUSED}
      >
        {upload.isPending ? "Attaching…" : "Attach"}
        <input
          type="file"
          className="hidden"
          // Asked at the control rather than read from a variable above it:
          // the guard's contract is that a control says what it needs where
          // somebody reading the control can see it.
          disabled={!may("bookkeeping", "update")}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload.mutate(file);
          }}
        />
      </label>
      {failure ? <ErrorNote error={failure} /> : null}
    </span>
  );
}
