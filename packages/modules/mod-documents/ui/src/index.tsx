import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  type Category,
  categoryLabel,
} from "../../src/categories";
import { api, listUi, may, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  Row,
  SectionHeading,
  Select,
  Table,
  Tabs,
  Toolbar,
  Writable,
  formatDate,
  muted,
} = ui;

const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

interface Expiry {
  state: "expired" | "expiring" | "valid" | "none";
  daysRemaining: number | null;
}

interface Doc {
  id: string;
  name: string;
  category: string;
  expiresOn: string | null;
  sizeBytes: number | null;
  mimeType: string | null;
  notes: string | null;
  folderId: string | null;
  /** The customer this belongs to, when it belongs to one. */
  contactId: string | null;
  contactName: string | null;
  expiry: Expiry;
  /** Whoever has this file open, and null when nobody has. */
  lockedBy: string | null;
  lockedByName: string | null;
  lockedByMe: boolean;
}

interface Folder {
  id: string;
  name: string;
  parentId: string | null;
}

interface Listing {
  documents: Doc[];
  folders: Folder[];
  breadcrumb: Folder[];
  expiredCount: number;
  expiringCount: number;
  disk: {
    usedPercent: number;
    fullAtPercent: number;
    warnAtPercent: number;
    state: "ok" | "nearly-full" | "full";
  } | null;
}

interface Share {
  id: string;
  hasPassword: boolean;
  expiresAt: string | null;
  mode: "download" | "view";
  maxDownloads: number | null;
  downloadCount: number;
  createdAt: string;
}

/**
 * The whole point of the expiry half, said in a few words.
 *
 * "Expired 40 days ago" and "12 days left" are the two sentences a business
 * needs; a date on its own makes them do the arithmetic.
 */
function expiryLabel(e: Expiry): string {
  if (e.state === "none" || e.daysRemaining === null) return "—";
  if (e.daysRemaining < 0) {
    const days = Math.abs(e.daysRemaining);
    return `expired ${days} day${days === 1 ? "" : "s"} ago`;
  }
  if (e.daysRemaining === 0) return "expires today";
  return `${e.daysRemaining} day${e.daysRemaining === 1 ? "" : "s"} left`;
}

function expiryStyle(e: Expiry) {
  if (e.state === "expired") return { color: "var(--text-danger)" };
  if (e.state === "expiring") return { color: "var(--text-warning)" };
  return muted;
}

function size(bytes: number | null): string {
  if (!bytes) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const isText = (mime: string | null) =>
  !!mime &&
  (mime.startsWith("text/") ||
    ["application/json", "application/xml"].includes(mime.split(";")[0] ?? ""));

const canPreview = (mime: string | null) =>
  !!mime &&
  mime !== "image/svg+xml" &&
  (mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime === "application/pdf" ||
    isText(mime));

/** The kind of thing a file is, for the icon and for the eye. */
function kindOf(mime: string | null): string {
  if (!mime) return "file";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime.includes("json") || mime.includes("xml"))
    return "text";
  if (mime.includes("zip") || mime.includes("compressed")) return "archive";
  return "file";
}

/**
 * A glyph per kind, drawn rather than fetched.
 *
 * The reference uses an icon font. A bundle customers download should not
 * carry one for eight shapes, and a letter in a tinted square is legible at
 * every size a file tile is ever drawn at.
 *
 * **The tint is the background, never the ink.** Drawing the letters in the
 * same colour as their 18% wash looked right and failed WCAG AA on all eight
 * shapes — from 1.75:1 for the archive green to 3.80:1 for the text slate,
 * against a 4.5 threshold. `INK` darkens the tint for the glyph itself, which
 * keeps each kind's identity and clears AA on every one.
 *
 * Found on 2026-10-01 by an end-to-end walk against a real instance: axe
 * reported `#64748b on #dbdbdb = 3.43:1`, and only for the text tile, because
 * the seed fixture files one text document and nothing else. Every other kind
 * was failing the same way and had nothing on screen to prove it. A guard that
 * can only see what the fixture puts in front of it is a guard with a fixture
 * for a blind spot.
 */
const INK = (tint: string) => `color-mix(in srgb, ${tint} 60%, black)`;
const GLYPH: Record<string, { text: string; tint: string }> = {
  image: { text: "IMG", tint: "#0ea5e9" },
  pdf: { text: "PDF", tint: "#ef4444" },
  video: { text: "VID", tint: "#a855f7" },
  audio: { text: "AUD", tint: "#f59e0b" },
  text: { text: "TXT", tint: "#64748b" },
  archive: { text: "ZIP", tint: "#84cc16" },
  file: { text: "FILE", tint: "#94a3b8" },
};

/**
 * A folder is a shape, not an abbreviation.
 *
 * It said "DIR" — a word no business uses about its own filing, on a screen
 * where everything else is plain English. PDF and ZIP stay as letters because
 * people say those; "DIR" is what a programmer calls a folder.
 *
 * Drawn rather than fetched, for the same reason as the letters: a bundle
 * customers download should not carry an icon font for one shape.
 */
const FOLDER_TINT = "#f59e0b";

function Glyph({ kind, large }: { kind: string; large?: boolean }) {
  const size = large ? "3.25rem" : "1.6rem";

  if (kind === "folder") {
    return (
      <span
        aria-hidden
        className="inline-flex items-center justify-center rounded"
        style={{
          width: size,
          height: size,
          background: `color-mix(in srgb, ${FOLDER_TINT} 18%, transparent)`,
          // The stroke is a graphic, so 1.4.11 asks 3:1 of it; the tint gave
          // 1.88. Darkened like the letters, and for the same reason.
          color: INK(FOLDER_TINT),
        }}
      >
        <svg
          viewBox="0 0 24 24"
          width={large ? 26 : 14}
          height={large ? 26 : 14}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          role="presentation"
        >
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </svg>
      </span>
    );
  }

  const g = GLYPH[kind] ?? GLYPH.file;
  return (
    <span
      aria-hidden
      className="inline-flex items-center justify-center rounded font-semibold"
      style={{
        width: size,
        height: size,
        fontSize: large ? ".7rem" : ".5rem",
        letterSpacing: ".02em",
        background: `color-mix(in srgb, ${g?.tint} 18%, transparent)`,
        color: g ? INK(g.tint) : undefined,
      }}
    >
      {g?.text}
    </span>
  );
}

/**
 * The file store, in the shape of a file manager.
 *
 * Rebuilt against the reference on 2026-08-28. It was a table with three buttons
 * on every row, which is a spreadsheet of files rather than somewhere to keep
 * them: what a person does with files is look at them, pick some, and do one
 * thing to the lot.
 *
 * So: a path bar, a grid of tiles or a list, click to select and double-click
 * to open, and the actions in one toolbar that appears when something is
 * chosen. Dropping files anywhere on the listing uploads them into the folder
 * being looked at.
 *
 * Expiry stays, because it is ours rather than the reference's: a business
 * that needs to know when its public liability certificate lapses also needs
 * somewhere to put the lease.
 */
function Documents() {
  const qc = useQueryClient();
  const [view, setView] = useState<"grid" | "list">("grid");
  /** What is chosen. The toolbar is built from it, not from a row. */
  const [picked, setPicked] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [newFolder, setNewFolder] = useState(false);
  const [showing, setShowing] = useState<Doc | null>(null);
  const [sharing, setSharing] = useState<Doc | null>(null);
  const [renaming, setRenaming] = useState<Doc | null>(null);
  const [moving, setMoving] = useState(false);
  const [dropping, setDropping] = useState(false);

  /**
   * The shared list machinery. The folder being looked at is a filter, so
   * stepping into one goes back to page one the same way a search does; the
   * folders, breadcrumb, expiry counts and the disk figure ride beside the
   * rows and are read off `response` rather than fetched again.
   */
  const state = useListState({ sort: "urgency", order: "asc" });
  const folderId = state.filters.folderId ?? null;
  const query = state.q.trim();
  const {
    rows: documents,
    total,
    paginated,
    isLoading,
    error,
    response,
  } = listUi.useListQuery<Doc>("documents", state);

  /*
   * The name and the two controls either side of it are fixed: the tick is how
   * anything gets done to a file, and Download is why most people open this
   * screen at all. A cabinet where nothing expires reads "—" down Expires and
   * "no date" down Status, which is two columns of width for a feature that
   * business does not use.
   */
  const columns = useColumns("documents", [
    { field: "name", label: "Name", fixed: true },
    { field: "category", label: "Kind" },
    { field: "sizeBytes", label: "Size" },
    { field: "expiresOn", label: "Expires" },
    { field: "status", label: "Status" },
  ]);

  const refresh = () => {
    setPicked([]);
    qc.invalidateQueries({ queryKey: ["documents"] });
    // Every mutation here is also a line in the activity log.
    qc.invalidateQueries({ queryKey: ["documents/activity"] });
  };

  /**
   * A choice does not outlive the listing it was made in: turning a page or
   * changing what is asked for drops it, or the toolbar would act on files
   * that are no longer on screen.
   */
  const asked = listUi.listQueryString(state, true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `asked` is the trigger, not an input — the effect fires when the question changes.
  useEffect(() => setPicked([]), [asked]);

  const remove = useMutation({
    mutationFn: async (ids: string[]) => {
      /*
       * Where it got to, when it does not get all the way.
       *
       * A loop of writes that throws on the first failure leaves the ones
       * before it done and the ones after it untouched, and the screen
       * reported only the failure — so somebody who selected forty had no
       * way to know which of the two lists they were now looking at.
       */
      let done = 0;
      for (const id of ids) {
        try {
          await api(`/api/documents/${id}`, { method: "DELETE" });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${ids.length} deleted, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: refresh,
  });

  const copy = useMutation({
    mutationFn: async (ids: string[]) => {
      let done = 0;
      for (const id of ids) {
        try {
          await api(`/api/documents/${id}/copy`, {
            method: "POST",
            body: JSON.stringify({}),
          });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${ids.length} copied, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: refresh,
  });

  const removeFolder = useMutation({
    mutationFn: (id: string) =>
      api(`/api/documents/folders/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  /** Straight into the folder being looked at, from wherever they were let go. */
  const dropped = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) {
        const form = new FormData();
        form.append("file", file);
        form.append("name", file.name);
        if (folderId) form.append("folderId", folderId);
        const res = await fetch("/api/documents", {
          method: "POST",
          body: form,
          credentials: "include",
        });
        if (!res.ok) {
          const said = `${file.name} could not be uploaded`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  const data = response as unknown as Listing | undefined;
  if (!data) return null;

  const chosen = documents.filter((d) => picked.includes(d.id));
  const only = chosen.length === 1 ? chosen[0] : null;

  const toggle = (id: string, additive: boolean) =>
    setPicked((current) =>
      additive
        ? current.includes(id)
          ? current.filter((x) => x !== id)
          : [...current, id]
        : current.length === 1 && current[0] === id
          ? []
          : [id],
    );

  const open = (d: Doc) => {
    if (canPreview(d.mimeType)) setShowing(d);
    else window.location.href = `/api/documents/${d.id}/file`;
  };

  return (
    /* A drop target is not a control: the Upload button beside it is the
       keyboard path, and dragging is an addition rather than the only way in. */
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the Upload button beside it is the keyboard path
    <div
      className={`flex flex-col gap-(--gap-stack) ${
        dropping
          ? "outline-2 outline-(--color-brand-500) outline-offset-8 outline-dashed"
          : ""
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDropping(false);
        const files = [...e.dataTransfer.files];
        // A drop is the same post as "Upload", on `documents:["create"]`; a
        // reader's drop was sent and refused.
        if (files.length > 0 && may("documents", "create")) {
          dropped.mutate(files);
        }
      }}
    >
      <Toolbar className="justify-between">
        {/* Where you are, and every step back to the top. */}
        <nav className="flex items-center gap-(--gap-tight) text-sm">
          <button
            type="button"
            className={folderId || query ? "link" : "link-muted"}
            onClick={() => {
              state.setFilter({ folderId: undefined });
              state.setQ("");
            }}
          >
            All documents
          </button>
          {data.breadcrumb.map((f) => (
            <span key={f.id} className="flex items-center gap-(--gap-tight)">
              <span style={muted}>/</span>
              <button
                type="button"
                className="link"
                onClick={() => state.setFilter({ folderId: f.id })}
              >
                {f.name}
              </button>
            </span>
          ))}
        </nav>

        <Toolbar>
          <Input
            value={state.q}
            placeholder="Search everything"
            className="w-48"
            onChange={(e) => state.setQ(e.target.value)}
          />
          <SortMenu
            state={state}
            fields={[
              { field: "urgency", label: "Urgency", order: "asc" },
              { field: "name", label: "Name", order: "asc" },
              { field: "uploadedAt", label: "Newest", order: "desc" },
              { field: "sizeBytes", label: "Size", order: "desc" },
            ]}
          />
          {/* Only the list has columns to choose. The tiles are a name, a size
              and whatever is wrong with the date, and there is nothing in that
              to turn off. */}
          {view === "list" ? <ColumnsMenu state={columns} /> : null}
          {/* Tiles for photographs, a list for everything with a date on it. */}
          <div className="flex gap-(--gap-tight)">
            {(["grid", "list"] as const).map((option) => (
              <Button
                key={option}
                variant={view === option ? "primary" : "secondary"}
                aria-pressed={view === option}
                onClick={() => setView(option)}
              >
                {option === "grid" ? "Tiles" : "List"}
              </Button>
            ))}
          </div>
          {/* Opened a naming form for a reader; folders post on
              `documents:["create"]`. */}
          <Button
            needs={{ documents: ["create"] }}
            variant="secondary"
            onClick={() => setNewFolder((v) => !v)}
          >
            New folder
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              // A plain link rather than fetch: the browser's own download is
              // what a person expects, and it survives a large archive.
              window.location.href = folderId
                ? `/api/documents/archive?folderId=${folderId}`
                : "/api/documents/archive";
            }}
          >
            Download folder
          </Button>
          {/* Opened the file picker for a reader; an upload posts on
              `documents:["create"]`. */}
          <Button
            needs={{ documents: ["create"] }}
            onClick={() => setAdding((v) => !v)}
          >
            {adding ? "Cancel" : "Upload"}
          </Button>
        </Toolbar>
      </Toolbar>

      {/*
        What can be done to what is chosen.

        One toolbar rather than three buttons on every row: a person picks the
        four certificates that expired and deletes them once, and a table that
        makes them press Delete four times is a table that gets it wrong.
      */}
      {picked.length > 0 ? (
        <Card className="py-2">
          <Toolbar>
            <span className="text-sm font-medium">{picked.length} chosen</span>
            {only ? (
              /* Rename and move opened forms for a reader; both save on
                 `documents:["update"]`. */
              <Button
                needs={{ documents: ["update"] }}
                variant="secondary"
                onClick={() => setRenaming(only)}
              >
                Edit
              </Button>
            ) : null}
            <Button
              needs={{ documents: ["update"] }}
              variant="secondary"
              onClick={() => setMoving(true)}
            >
              Move
            </Button>
            {only ? (
              <Button variant="secondary" onClick={() => setSharing(only)}>
                Share
              </Button>
            ) : null}
            <Button
              needs={{ documents: ["create"] }}
              variant="secondary"
              onClick={() => copy.mutate(picked)}
              disabled={copy.isPending}
            >
              Duplicate
            </Button>
            {/* Not asked: this puts them in the trash for thirty days, and
                the toolbar above already says how many are chosen. */}
            <Button
              needs={{ documents: ["delete"] }}
              variant="secondary"
              onClick={() => remove.mutate(picked)}
              disabled={remove.isPending}
            >
              Delete
            </Button>
            <button
              type="button"
              className="ml-auto text-sm link-muted"
              onClick={() => setPicked([])}
            >
              Clear
            </button>
          </Toolbar>
        </Card>
      ) : null}

      {/*
        The disk speaks up while deleting something still fixes it quietly —
        an upload that fails is the wrong way to learn the volume filled up.
        Deleting and downloading keep working throughout, which is why the
        full-disk line points at Delete.
      */}
      {data.disk && data.disk.state !== "ok" ? (
        <div
          className="text-sm font-medium"
          style={{
            color:
              data.disk.state === "full"
                ? "var(--text-danger)"
                : "var(--text-warning)",
          }}
        >
          {data.disk.state === "full"
            ? `The disk is ${data.disk.usedPercent}% full, so uploads are paused. Delete files you no longer need, or ask your administrator to grow the volume.`
            : `The disk is ${data.disk.usedPercent}% full. Uploads stop at ${data.disk.fullAtPercent}% — worth clearing space now.`}
        </div>
      ) : null}

      {!query && (data.expiredCount > 0 || data.expiringCount > 0) ? (
        <div className="text-sm" style={muted}>
          {data.expiredCount > 0 ? (
            <strong style={{ color: "var(--text-danger)" }}>
              {data.expiredCount} expired
            </strong>
          ) : null}
          {data.expiredCount > 0 && data.expiringCount > 0 ? " · " : ""}
          {data.expiringCount > 0 ? (
            <strong style={{ color: "var(--text-warning)" }}>
              {data.expiringCount} expiring soon
            </strong>
          ) : null}
        </div>
      ) : null}

      {newFolder ? (
        <NewFolder
          parentId={folderId}
          onDone={() => {
            setNewFolder(false);
            refresh();
          }}
        />
      ) : null}

      {adding ? (
        <Upload
          folderId={folderId}
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}

      {renaming ? (
        <Rename
          document={renaming}
          onDone={() => {
            setRenaming(null);
            refresh();
          }}
        />
      ) : null}

      {moving ? (
        <MoveTo
          ids={picked}
          onDone={() => {
            setMoving(false);
            refresh();
          }}
        />
      ) : null}

      {/* Resolved against the listing on every render: locking a file the
          preview is already showing has to change the preview, and `showing`
          is the row as it was when somebody double-clicked it. */}
      {showing ? (
        <Preview
          document={documents.find((d) => d.id === showing.id) ?? showing}
          onClose={() => setShowing(null)}
        />
      ) : null}

      {sharing ? (
        <Sharing document={sharing} onClose={() => setSharing(null)} />
      ) : null}

      {data.folders.length === 0 && documents.length === 0 ? (
        <Empty title={query ? "Nothing matches" : "Nothing filed here yet"}>
          {query
            ? "Try part of a document's name."
            : "Anything a business has to be able to produce goes here — insurance, certificates, quotes, photographs from a job. Drop files anywhere on this page, or give one an expiry date and this screen will tell you before it lapses."}
        </Empty>
      ) : view === "grid" ? (
        <div className="grid grid-cols-2 gap-(--gap-stack) sm:grid-cols-4 lg:grid-cols-6">
          {data.folders.map((f) => (
            <button
              key={f.id}
              type="button"
              className="flex flex-col items-center gap-(--gap-tight) rounded-lg border border-line p-3 text-center"
              onClick={() => state.setFilter({ folderId: f.id })}
            >
              <Glyph kind="folder" large />
              <span className="w-full truncate text-sm font-medium">
                {f.name}
              </span>
            </button>
          ))}

          {documents.map((d) => {
            const on = picked.includes(d.id);
            return (
              <button
                key={d.id}
                type="button"
                className={`flex flex-col items-center gap-(--gap-tight) rounded-lg border p-3 text-center ${on ? "" : "border-line"}`}
                style={
                  on
                    ? {
                        borderColor: "var(--color-brand-500)",
                        background:
                          "color-mix(in srgb, var(--color-brand-500) 10%, transparent)",
                      }
                    : undefined
                }
                onClick={(e) => toggle(d.id, e.metaKey || e.ctrlKey)}
                onDoubleClick={() => open(d)}
              >
                {/* An image is its own icon. Anything else gets a glyph. */}
                {kindOf(d.mimeType) === "image" ? (
                  <img
                    src={`/api/documents/${d.id}/preview`}
                    alt=""
                    className="h-13 w-full rounded object-cover"
                  />
                ) : (
                  <Glyph kind={kindOf(d.mimeType)} large />
                )}
                <span className="w-full truncate text-sm font-medium">
                  {d.name}
                </span>
                <span className="text-xs" style={muted}>
                  {size(d.sizeBytes)}
                </span>
                {d.expiry.state !== "none" && d.expiry.state !== "valid" ? (
                  <span className="text-xs" style={expiryStyle(d.expiry)}>
                    {expiryLabel(d.expiry)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : (
        <Table
          headers={[
            "",
            "Name",
            ...(columns.shown("category") ? ["Kind"] : []),
            ...(columns.shown("sizeBytes") ? ["Size"] : []),
            ...(columns.shown("expiresOn") ? ["Expires"] : []),
            ...(columns.shown("status") ? ["Status"] : []),
            "",
          ]}
        >
          {data.folders.map((f) => (
            <Row key={f.id}>
              <td />
              <td className="py-2 font-medium">
                <button
                  type="button"
                  className="link flex items-center gap-(--gap-tight)"
                  onClick={() => state.setFilter({ folderId: f.id })}
                >
                  <Glyph kind="folder" />
                  {f.name}
                </button>
              </td>
              {/* A folder has none of these, and it still has to take up the
                  same width as a row that does — one cell short and every
                  file below it shifts a column left. */}
              {columns.shown("category") ? <td style={muted}>folder</td> : null}
              {columns.shown("sizeBytes") ? <td style={muted}>—</td> : null}
              {columns.shown("expiresOn") ? <td style={muted}>—</td> : null}
              {columns.shown("status") ? <td style={muted}>—</td> : null}
              <td className="text-right">
                {/* Not asked: the server refuses a folder with anything in
                    it, so the only thing one press can take is an empty
                    shelf. */}
                <MenuItem
                  className="text-sm link-danger w-auto p-0"
                  needs={{ documents: ["delete"] }}
                  onClick={() => removeFolder.mutate(f.id)}
                  disabled={removeFolder.isPending}
                >
                  Delete
                </MenuItem>
              </td>
            </Row>
          ))}

          {documents.map((d) => (
            <Row key={d.id}>
              <td className="py-2">
                <input
                  type="checkbox"
                  aria-label={`Choose ${d.name}`}
                  checked={picked.includes(d.id)}
                  onChange={() => toggle(d.id, true)}
                />
              </td>
              <td className="py-2 font-medium">
                <button
                  type="button"
                  className="link flex items-center gap-(--gap-tight) text-left"
                  onClick={() => open(d)}
                >
                  <Glyph kind={kindOf(d.mimeType)} />
                  {d.name}
                </button>
                {d.notes ? (
                  <div className="text-xs" style={muted}>
                    {d.notes}
                  </div>
                ) : null}
                {d.contactName ? (
                  <div className="text-xs" style={muted}>
                    For {d.contactName}
                  </div>
                ) : null}
                {d.lockedByName ? (
                  <div className="text-xs" style={muted}>
                    Open with {d.lockedByMe ? "you" : d.lockedByName}
                  </div>
                ) : null}
              </td>
              {columns.shown("category") ? (
                <td style={muted}>{categoryLabel(d.category)}</td>
              ) : null}
              {columns.shown("sizeBytes") ? (
                <td style={muted}>{size(d.sizeBytes)}</td>
              ) : null}
              {columns.shown("expiresOn") ? (
                <td style={muted}>
                  {d.expiresOn ? formatDate(d.expiresOn) : "—"}
                </td>
              ) : null}
              {columns.shown("status") ? (
                <td style={expiryStyle(d.expiry)}>{expiryLabel(d.expiry)}</td>
              ) : null}
              <td className="text-right">
                <a
                  href={`/api/documents/${d.id}/file`}
                  className="text-sm link-muted"
                >
                  Download
                </a>
              </td>
            </Row>
          ))}
        </Table>
      )}

      {paginated ? <Pagination state={state} total={total} /> : null}

      {dropped.error ? <ErrorNote error={dropped.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {removeFolder.error ? <ErrorNote error={removeFolder.error} /> : null}
      {copy.error ? <ErrorNote error={copy.error} /> : null}
    </div>
  );
}

/**
 * Whose file this is.
 *
 * `contactId` had been on a document since the module was written, and the
 * published documentation said "a document attaches to the customer it belongs
 * to" — while nothing in the product could set it or show it. A column only a
 * hand-written multipart request could reach is a feature nobody has.
 *
 * Its own endpoint rather than the CRM's list: somebody whose job is the filing
 * cabinet has no reason to hold `crm: read`. Searchable, because the list is
 * capped at five hundred and a business with ten thousand contacts would
 * otherwise be offered five hundred names beginning with A.
 */
function CustomerPicker({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (id: string) => void;
  hint?: string;
}) {
  const [q, setQ] = useState("");
  const contacts = useQuery({
    queryKey: ["documents-contacts", q],
    queryFn: () =>
      api<{ contacts: { id: string; name: string }[]; more: boolean }>(
        `/api/documents/contacts${q ? `?q=${encodeURIComponent(q)}` : ""}`,
      ),
  });
  const found = contacts.data?.contacts ?? [];

  return (
    <Field
      label="Customer"
      hint={hint ?? "Leave blank for anything that is not about one customer."}
    >
      <div className="flex flex-col gap-(--gap-tight)">
        <Select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Nobody in particular</option>
          {/* The one already chosen stays offered even when a search has
              narrowed the list past it — otherwise typing a name changes the
              answer to whatever happens to be first. */}
          {value && !found.some((c) => c.id === value) ? (
            <option value={value}>The customer already chosen</option>
          ) : null}
          {found.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contact.name}
            </option>
          ))}
        </Select>
        {contacts.data?.more || q ? (
          <Input
            value={q}
            placeholder="Search by name"
            onChange={(e) => setQ(e.target.value)}
          />
        ) : null}
      </div>
    </Field>
  );
}

/** Renaming, which the reference does in place and this does in a row. */
function Rename({ document, onDone }: { document: Doc; onDone: () => void }) {
  const [name, setName] = useState(document.name);
  const [contactId, setContactId] = useState(document.contactId ?? "");
  const save = useMutation({
    mutationFn: () =>
      api(`/api/documents/${document.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.trim(),
          contactId: contactId || null,
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <Toolbar>
        <Field label="Name">
          <Input
            value={name}
            className="w-72"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        {/* Filing happens later, most of the time: a contract is uploaded the
            day it is signed and matched to the customer when somebody goes
            looking for it. */}
        <CustomerPicker
          value={contactId}
          onChange={setContactId}
          hint="Who this file is about."
        />
        <Button
          needs={{ documents: ["update"] }}
          onClick={() => save.mutate()}
          disabled={!name.trim()}
        >
          Save
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * Moving what is chosen into a folder.
 *
 * A list rather than drag-and-drop between panes: dragging a file onto a
 * folder is the gesture people get wrong, and there is no undo for filing
 * something where nobody looks.
 */
function MoveTo({ ids, onDone }: { ids: string[]; onDone: () => void }) {
  const [target, setTarget] = useState("");
  const folders = useQuery({
    queryKey: ["documents", "folders", "all"],
    queryFn: () => api<{ folders: Folder[] }>("/api/documents/folders"),
  });

  const move = useMutation({
    mutationFn: async () => {
      let done = 0;
      for (const id of ids) {
        try {
          await api(`/api/documents/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ folderId: target || null }),
          });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${ids.length} moved, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
    },
    onSuccess: onDone,
  });

  return (
    <Card>
      <Toolbar>
        <Field label={`Move ${ids.length} into`}>
          <Select
            value={target}
            className="w-64"
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">All documents</option>
            {(folders.data?.folders ?? []).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          needs={{ documents: ["update"] }}
          onClick={() => move.mutate()}
          disabled={move.isPending}
        >
          Move
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
      {move.error ? <ErrorNote error={move.error} /> : null}
    </Card>
  );
}

function NewFolder({
  parentId,
  onDone,
}: {
  parentId: string | null;
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () =>
      api("/api/documents/folders", {
        method: "POST",
        body: JSON.stringify({ name, parentId }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <Toolbar>
        <Field label="Folder name">
          <Input
            value={name}
            needs={{ documents: ["create"] }}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) create.mutate();
            }}
          />
        </Field>
        <Button
          needs={{ documents: ["create"] }}
          onClick={() => create.mutate()}
          disabled={create.isPending || !name.trim()}
        >
          Create
        </Button>
      </Toolbar>
      {create.error ? <ErrorNote error={create.error} /> : null}
    </Card>
  );
}

function Upload({
  folderId,
  onDone,
}: {
  folderId: string | null;
  onDone: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<Category>("other");
  const [expiresOn, setExpiresOn] = useState("");
  const [notes, setNotes] = useState("");
  const [contactId, setContactId] = useState("");

  const send = useMutation({
    mutationFn: async () => {
      const file = fileRef.current?.files?.[0];
      if (!file) {
        const said = "Choose a file first";
        throw Object.assign(new Error(said), { serverMessage: said });
      }

      // Multipart, not JSON: the file goes to the instance's own disk, so
      // there is no object storage to sign a URL against.
      const form = new FormData();
      form.set("file", file);
      form.set("name", name || file.name);
      form.set("category", category);
      if (folderId) form.set("folderId", folderId);
      if (expiresOn) form.set("expiresOn", expiresOn);
      if (notes) form.set("notes", notes);
      if (contactId) form.set("contactId", contactId);

      const res = await fetch("/api/documents", {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        const said = body.error ?? "That did not upload";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
      return res.json();
    },
    onSuccess: onDone,
  });

  return (
    <Card>
      <div className="flex flex-col gap-(--gap-stack)">
        <div className="grid gap-(--gap-stack) sm:grid-cols-2">
          <Field label="File" hint="Up to 100MB.">
            <input
              ref={fileRef}
              type="file"
              className="w-full text-sm"
              onChange={(e) => {
                if (!name && e.target.files?.[0])
                  setName(e.target.files[0].name);
              }}
            />
          </Field>
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Kind">
            <Select
              value={category}
              onChange={(e) => setCategory(e.target.value as Category)}
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_LABELS[c]}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Expires"
            hint="Leave blank for anything that does not expire."
          >
            <Input
              type="date"
              value={expiresOn}
              onChange={(e) => setExpiresOn(e.target.value)}
            />
          </Field>
          <Field label="Notes">
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <CustomerPicker value={contactId} onChange={setContactId} />
        </div>

        {send.error ? <ErrorNote error={send.error} /> : null}

        <Toolbar>
          <Button
            needs={{ documents: ["create"] }}
            onClick={() => send.mutate()}
            disabled={send.isPending}
          >
            {send.isPending ? "Uploading…" : "Upload"}
          </Button>
        </Toolbar>
      </div>
    </Card>
  );
}

interface VersionRow {
  id: string;
  sizeBytes: number | null;
  replacedByName: string | null;
  replacedAt: string;
}

/**
 * What this file used to be.
 *
 * Every save, and every replacement uploaded over a file that is not text,
 * keeps what it replaced; restoring swaps it back and keeps today's copy as a
 * version in turn, so nothing is ever lost by looking. The newest ten are
 * kept, for up to a year — versions are the customer's own disk, and history
 * that grows for ever is a disk that fills.
 */
function Versions({ doc, onRestored }: { doc: Doc; onRestored: () => void }) {
  const qc = useQueryClient();
  const versions = useQuery({
    queryKey: ["documents", "versions", doc.id],
    queryFn: () =>
      api<{ versions: VersionRow[] }>(`/api/documents/${doc.id}/versions`),
  });
  const restore = useMutation({
    mutationFn: (versionId: string) =>
      api(`/api/documents/${doc.id}/versions/${versionId}/restore`, {
        method: "POST",
      }),
    onSuccess: async () => {
      // Awaited, so the editor re-seeds from the restored wording rather
      // than from what the cache still held when the restore landed.
      await qc.invalidateQueries({ queryKey: ["documents"] });
      qc.invalidateQueries({ queryKey: ["documents/activity"] });
      onRestored();
    },
  });

  const rows = versions.data?.versions ?? [];
  if (versions.isLoading || rows.length === 0) return null;

  return (
    <div className="flex flex-col gap-(--gap-tight)">
      <SectionHeading level={3}>Earlier versions</SectionHeading>
      <Table headers={["Replaced", "By", "Size", ""]}>
        {rows.map((v) => (
          <Row key={v.id}>
            <td className="py-2">{formatDate(v.replacedAt)}</td>
            <td style={muted}>{v.replacedByName ?? "—"}</td>
            <td style={muted}>{size(v.sizeBytes)}</td>
            <td className="text-right">
              <Button
                needs={{ documents: ["update"] }}
                variant="secondary"
                onClick={() => restore.mutate(v.id)}
                disabled={restore.isPending}
              >
                Restore
              </Button>
            </td>
          </Row>
        ))}
      </Table>
      {restore.error ? <ErrorNote error={restore.error} /> : null}
    </div>
  );
}

/**
 * A new version of a file nobody can type into.
 *
 * The editor had this all along and everything else had nothing: replacing a
 * contract, a scan or a spreadsheet meant uploading it again, which made a
 * second file beside the first with the same name and no connection to it.
 * A store that keeps the history of a note and not of a signed PDF has it
 * the wrong way round.
 *
 * Deliberately not a drop target on the row. Replacing the contents of a
 * file somebody has already shared and linked to is not a thing to do by
 * missing a folder with the mouse.
 */
function ReplaceContents({ doc }: { doc: Doc }) {
  const qc = useQueryClient();
  const pick = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<File | null>(null);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      // No JSON content-type: the browser sets the multipart boundary, and
      // one set by hand is a body the server cannot read.
      return api(`/api/documents/${doc.id}/content`, {
        method: "POST",
        body: form,
      });
    },
    onSuccess: () => {
      setChosen(null);
      qc.invalidateQueries({ queryKey: ["documents"] });
      qc.invalidateQueries({ queryKey: ["documents/activity"] });
    },
  });

  return (
    <>
      <input
        ref={pick}
        type="file"
        className="hidden"
        aria-label={`Choose a new version of ${doc.name}`}
        onChange={(e) => {
          const file = e.currentTarget.files?.[0] ?? null;
          // Cleared either way, so choosing the same file twice still fires.
          e.currentTarget.value = "";
          setChosen(file);
        }}
      />
      {/*
       * Choosing and replacing are two presses on purpose. This overwrites a
       * file somebody has already filed, shared and linked to, and the name
       * of what is about to go over it is worth reading first.
       */}
      {chosen ? (
        <Button
          needs={{ documents: ["update"] }}
          onClick={() => upload.mutate(chosen)}
          disabled={upload.isPending}
        >
          {upload.isPending ? "Uploading…" : `Replace with ${chosen.name}`}
        </Button>
      ) : (
        // Opened the file picker for a reader; replacing is a put on
        // `documents:["update"]`.
        <Button
          needs={{ documents: ["update"] }}
          variant="secondary"
          onClick={() => pick.current?.click()}
        >
          Upload new version
        </Button>
      )}
      {upload.error ? <ErrorNote error={upload.error} /> : null}
    </>
  );
}

/**
 * Take the file, or give it back.
 *
 * One button, because there is only ever one thing to do: lock what nobody
 * holds, release what you hold. Somebody else's lock shows Release too — an
 * administrator is allowed to lift it, and anybody else is told no by the
 * server rather than by a button that quietly is not there. A control that
 * vanishes teaches people the feature is broken; one that refuses and says
 * why teaches them who to ask.
 */
function Lock({ doc }: { doc: Doc }) {
  const qc = useQueryClient();
  const held = Boolean(doc.lockedBy);
  const change = useMutation({
    mutationFn: () =>
      api(`/api/documents/${doc.id}/lock`, {
        method: held ? "DELETE" : "POST",
      }),
    // list-invalidation-ignore: taking or releasing a lock writes nothing the activity log records — the log deliberately skips metadata edits — so "documents/activity" has nothing to refresh here
    onSuccess: () => qc.invalidateQueries({ queryKey: ["documents"] }),
  });

  return (
    <>
      <Button
        needs={{ documents: ["update"] }}
        variant="secondary"
        disabled={change.isPending}
        onClick={() => change.mutate()}
      >
        {held
          ? doc.lockedByMe
            ? "Release"
            : `Release ${doc.lockedByName ?? ""}'s lock`
          : "Lock while I work"}
      </Button>
      {change.error ? <ErrorNote error={change.error} /> : null}
    </>
  );
}

/**
 * Looking at a file without leaving the screen.
 *
 * Images, video, audio and PDFs come from the preview route, which serves them
 * sandboxed — an uploaded file is a stranger's document, and one that could
 * run a script here would run it against whoever is signed in. Text is fetched
 * as text and shown in a box that can also save it back.
 */
function Preview({
  document: doc,
  onClose,
}: {
  document: Doc;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const editable = isText(doc.mimeType);
  const [text, setText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  const content = useQuery({
    queryKey: ["documents", "text", doc.id],
    queryFn: () => api<{ text: string }>(`/api/documents/${doc.id}/text`),
    enabled: editable,
  });

  useEffect(() => {
    if (content.data && text === null) setText(content.data.text);
  }, [content.data, text]);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/documents/${doc.id}/text`, {
        method: "PUT",
        body: JSON.stringify({ text: text ?? "" }),
      }),
    onSuccess: () => {
      setDirty(false);
      qc.invalidateQueries({ queryKey: ["documents"] });
      // An edit is also a line in the activity log.
      qc.invalidateQueries({ queryKey: ["documents/activity"] });
    },
  });

  const src = `/api/documents/${doc.id}/preview`;
  const mime = doc.mimeType ?? "";

  return (
    <Card>
      <SectionHeading
        level={3}
        trailing={
          <Toolbar>
            <Lock doc={doc} />
            {/* The editor has Save; everything else gets this. */}
            {editable ? null : <ReplaceContents doc={doc} />}
            <a href={`/api/documents/${doc.id}/file`}>
              <Button variant="secondary">Download</Button>
            </a>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </Toolbar>
        }
      >
        {doc.name}
      </SectionHeading>

      {doc.lockedByName && !doc.lockedByMe ? (
        <p className="mb-(--gap-toolbar) text-sm" style={muted}>
          {doc.lockedByName} has this file open. You can read it and download
          it; saving over it, rolling it back and deleting it wait until they
          release it — or until an administrator does.
        </p>
      ) : null}

      {editable ? (
        content.isLoading ? (
          <Loading />
        ) : content.error ? (
          <ErrorNote error={content.error} />
        ) : (
          <div className="flex flex-col gap-(--gap-toolbar)">
            <textarea
              className="h-80 w-full rounded border p-2 font-mono text-sm"
              value={text ?? ""}
              onChange={(e) => {
                setText(e.target.value);
                setDirty(true);
              }}
            />
            <Toolbar>
              <Button
                needs={{ documents: ["update"] }}
                onClick={() => save.mutate()}
                disabled={!dirty || save.isPending}
              >
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <span className="text-xs" style={muted}>
                {dirty ? "Unsaved changes" : "Saved"}
              </span>
            </Toolbar>
            {save.error ? <ErrorNote error={save.error} /> : null}
            <Versions
              doc={doc}
              onRestored={() => {
                // Drop the editor's copy so the restored wording re-seeds it.
                setText(null);
                setDirty(false);
              }}
            />
          </div>
        )
      ) : mime.startsWith("image/") ? (
        <img src={src} alt={doc.name} className="max-h-[32rem] rounded" />
      ) : mime.startsWith("video/") ? (
        // biome-ignore lint/a11y/useMediaCaption: an uploaded file carries no captions
        <video src={src} controls className="max-h-[32rem] w-full rounded" />
      ) : mime.startsWith("audio/") ? (
        // biome-ignore lint/a11y/useMediaCaption: an uploaded file carries no captions
        <audio src={src} controls className="w-full" />
      ) : (
        <iframe
          src={src}
          title={doc.name}
          className="h-[32rem] w-full rounded border"
        />
      )}

      {/*
       * The history, for a file of any kind.
       *
       * It used to render inside the editor's own branch, so a PDF with three
       * versions behind it showed none of them — the panel existed and the
       * only screen that drew it was the one for files you can type into.
       */}
      {editable ? null : (
        <div className="mt-(--gap-toolbar)">
          <Versions doc={doc} onRestored={() => undefined} />
        </div>
      )}
    </Card>
  );
}

/** Links to this file, and how to stop them. */
function Sharing({
  document: doc,
  onClose,
}: {
  document: Doc;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [mode, setMode] = useState<"download" | "view">("download");
  const [maxDownloads, setMaxDownloads] = useState("");
  // The full link exists only in the creation response — the server keeps a
  // hash of the token, so this is the one chance to copy it.
  const [newLink, setNewLink] = useState<string | null>(null);

  const shares = useQuery({
    queryKey: ["documents", "shares", doc.id],
    queryFn: () => api<{ shares: Share[] }>(`/api/documents/${doc.id}/shares`),
  });

  const create = useMutation({
    mutationFn: () =>
      api<{ share: { url: string } }>(`/api/documents/${doc.id}/shares`, {
        method: "POST",
        body: JSON.stringify({
          password: password || undefined,
          expiresAt: expiresAt || undefined,
          mode,
          maxDownloads: maxDownloads ? Number(maxDownloads) : undefined,
        }),
      }),
    onSuccess: (made) => {
      setPassword("");
      setExpiresAt("");
      setMode("download");
      setMaxDownloads("");
      setNewLink(`${window.location.origin}${made.share.url}`);
      qc.invalidateQueries({ queryKey: ["documents", "shares", doc.id] });
    },
  });

  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(`/api/documents/shares/${id}`, { method: "DELETE" }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["documents", "shares", doc.id] }),
  });

  return (
    <Card>
      <div className="flex flex-col gap-(--gap-stack)">
        <SectionHeading
          level={3}
          trailing={
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          }
        >
          Share {doc.name}
        </SectionHeading>

        {/* "Share" stays open so a reader sees the links already made; the
            boxes for a new one were typeable, and it posts on
            `documents:["update"]`. */}
        <Writable needs={{ documents: ["update"] }}>
          <div className="grid gap-(--gap-stack) sm:grid-cols-3">
            <Field
              label="Password"
              hint="Optional. Anyone with the link is asked for it."
            >
              <Input
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <Field
              label="Expires"
              hint="Optional. The link stops working then."
            >
              <Input
                type="date"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </Field>
            <Field
              label="What the link allows"
              hint={
                canPreview(doc.mimeType)
                  ? "View only shows the file in the browser without handing it over."
                  : "This file cannot be shown in a browser, so a link downloads it."
              }
            >
              <Select
                value={mode}
                onChange={(e) => setMode(e.target.value as "download" | "view")}
                disabled={!canPreview(doc.mimeType)}
              >
                <option value="download">Download</option>
                {canPreview(doc.mimeType) ? (
                  <option value="view">View only</option>
                ) : null}
              </Select>
            </Field>
            <Field
              label="Download limit"
              hint="Optional. The link stops working after this many uses."
            >
              <Input
                type="number"
                min={1}
                value={maxDownloads}
                onChange={(e) => setMaxDownloads(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ documents: ["update"] }}
                onClick={() => create.mutate()}
                disabled={create.isPending}
              >
                Create link
              </Button>
            </div>
          </div>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}

        {newLink ? (
          <div className="rounded border border-line p-(--pad-panel)">
            <p className="mb-(--gap-toolbar) text-sm">
              Copy this link now — for safety it is not kept anywhere and cannot
              be shown again. Revoking and creating a new one is the only redo.
            </p>
            <Toolbar>
              <code className="text-xs break-all">{newLink}</code>
              <Button
                variant="secondary"
                onClick={() => navigator.clipboard.writeText(newLink)}
              >
                Copy
              </Button>
            </Toolbar>
          </div>
        ) : null}

        <div>
          {shares.isLoading ? (
            <Loading />
          ) : shares.data && shares.data.shares.length > 0 ? (
            <Table
              headers={["Created", "Allows", "Password", "Expires", "Used", ""]}
            >
              {shares.data.shares.map((s) => (
                <Row key={s.id}>
                  <td className="py-2">{formatDate(s.createdAt)}</td>
                  <td style={muted}>
                    {s.mode === "view" ? "view only" : "download"}
                  </td>
                  <td style={muted}>{s.hasPassword ? "yes" : "no"}</td>
                  <td style={muted}>
                    {s.expiresAt ? formatDate(s.expiresAt) : "never"}
                  </td>
                  <td style={muted}>
                    {s.maxDownloads
                      ? `${s.downloadCount} of ${s.maxDownloads}`
                      : s.downloadCount}
                  </td>
                  <td className="text-right">
                    {/* Not asked: the file is untouched and another link is
                        one press away. */}
                    <Button
                      needs={{ documents: ["update"] }}
                      variant="secondary"
                      onClick={() => revoke.mutate(s.id)}
                      disabled={revoke.isPending}
                    >
                      Revoke
                    </Button>
                  </td>
                </Row>
              ))}
            </Table>
          ) : (
            <p className="text-sm" style={muted}>
              No links yet. A link hands this one file to somebody with no
              account here, and can be revoked at any time.
            </p>
          )}
        </div>
      </div>
      {revoke.error ? <ErrorNote error={revoke.error} /> : null}
    </Card>
  );
}

interface ActivityRow {
  id: string;
  at: string;
  action: string;
  documentName: string;
  actorName: string | null;
  detail: Record<string, unknown> | null;
}

/**
 * Every action the log records, in plain words. Copied rather than fetched —
 * the list lives in `src/activity.ts`, and this bundle has no way to import
 * server code. There is nowhere else the pairing is written for a browser.
 */
const ACTIVITY_ACTIONS: [string, string][] = [
  ["uploaded", "Uploaded"],
  ["downloaded", "Downloaded"],
  ["edited", "Edited"],
  ["renamed", "Renamed"],
  ["moved", "Moved"],
  ["copied", "Copied"],
  ["deleted", "Deleted"],
  ["restored", "Restored"],
  ["purged", "Deleted forever"],
  ["version.restored", "Version restored"],
  ["share.created", "Link created"],
  ["share.revoked", "Link revoked"],
  ["share.downloaded", "Downloaded by link"],
  ["upload_link.created", "Upload link created"],
  ["upload_link.revoked", "Upload link closed"],
];

const actionLabel = (action: string): string =>
  ACTIVITY_ACTIONS.find(([value]) => value === action)?.[1] ?? action;

/** The particulars of one line, said the way the action needs. */
function activityDetail(e: ActivityRow): string {
  const d = e.detail ?? {};
  if (e.action === "renamed" || e.action === "moved")
    return `${d.from} → ${d.to}`;
  if (e.action === "share.downloaded") return `from ${d.ip ?? "unknown"}`;
  // A deposit through an upload link: nobody signed in, so the link that
  // admitted them and the address they came from are the whole identity.
  if (e.action === "uploaded" && d.uploadLinkId)
    return `by upload link "${d.label}" from ${d.ip ?? "unknown"}`;
  if (e.action === "upload_link.created" && d.folder) return `into ${d.folder}`;
  if (e.action === "copied") return `of ${d.fromName}`;
  if (e.action === "deleted" && d.withFolder)
    return `with folder ${d.withFolder}`;
  return "";
}

/**
 * Who did what to which file, and when.
 *
 * An audit feed, so its filters are an action and a date range rather than a
 * search box — it is read when something has gone wrong, and "who downloaded
 * the payroll file last Tuesday" is a day and an action, not a phrase.
 *
 * "Someone with the link" is not a gap in the record: a share link used by a
 * person who never signed in is precisely the line an investigation is after,
 * and the address they came from rides in the detail column.
 */
function Activity() {
  const state = useListState({ sort: "at", order: "desc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<ActivityRow>("documents/activity", state);

  /*
   * The day and the file are the log; who and what are the two somebody
   * narrows by in the toolbar above, so a person who has already filtered to
   * one action is reading that word on every row.
   */
  const columns = useColumns("documents-activity", [
    { field: "at", label: "When", fixed: true },
    { field: "actor", label: "Who" },
    { field: "action", label: "Did what" },
    { field: "documentName", label: "File", fixed: true },
    { field: "detail", label: "Detail" },
  ]);

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Select
          value={state.filters.action ?? ""}
          className="w-44"
          aria-label="Filter by action"
          onChange={(e) =>
            state.setFilter({ action: e.target.value || undefined })
          }
        >
          <option value="">Everything</option>
          {ACTIVITY_ACTIONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Input
          type="date"
          value={state.filters.from ?? ""}
          aria-label="From this day"
          onChange={(e) =>
            state.setFilter({ from: e.target.value || undefined })
          }
        />
        <Input
          type="date"
          value={state.filters.to ?? ""}
          aria-label="Up to this day"
          onChange={(e) => state.setFilter({ to: e.target.value || undefined })}
        />
        <ColumnsMenu state={columns} />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty
          title={state.hasFilters ? "Nothing in that slice" : "No activity yet"}
        >
          {state.hasFilters
            ? "Try a wider window, or clear the action."
            : "Everything that happens to a file — uploads, downloads, renames, deletions, links made and used — is written down here as it happens."}
        </Empty>
      ) : (
        <Table
          headers={[
            "When",
            ...(columns.shown("actor") ? ["Who"] : []),
            ...(columns.shown("action") ? ["Did what"] : []),
            "File",
            ...(columns.shown("detail") ? ["Detail"] : []),
          ]}
        >
          {rows.map((e) => (
            <Row key={e.id}>
              <td className="py-2 whitespace-nowrap">{formatDate(e.at)}</td>
              {columns.shown("actor") ? (
                <td>
                  {e.actorName ?? (
                    <span style={muted}>Someone with the link</span>
                  )}
                </td>
              ) : null}
              {columns.shown("action") ? (
                <td>{actionLabel(e.action)}</td>
              ) : null}
              <td className="font-medium">{e.documentName}</td>
              {columns.shown("detail") ? (
                <td className="text-xs" style={muted}>
                  {activityDetail(e)}
                </td>
              ) : null}
            </Row>
          ))}
        </Table>
      )}

      {paginated ? <Pagination state={state} total={total} /> : null}
    </div>
  );
}

interface Trashed {
  id: string;
  name: string;
  category: string;
  sizeBytes: number | null;
  mimeType: string | null;
  deletedAt: string;
  /** Null where the person has left, or where the row predates the column. */
  deletedByName: string | null;
}

/**
 * What has been deleted and can still come back.
 *
 * The trash holds the bytes as well as the row — so it still costs disk, and
 * "Delete forever" and "Empty the trash" are the two biggest single ways a
 * business near the storage limit frees space. Deleting is never refused by
 * the disk guard; this screen is the way out it points at.
 */
function Trash() {
  const qc = useQueryClient();
  const trash = useQuery({
    queryKey: ["documents", "trash"],
    queryFn: () => api<{ trash: Trashed[] }>("/api/documents/trash"),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["documents"] });
    qc.invalidateQueries({ queryKey: ["documents/activity"] });
  };
  const restore = useMutation({
    mutationFn: (id: string) =>
      api(`/api/documents/${id}/restore`, { method: "POST" }),
    onSuccess: refresh,
  });
  const purge = useMutation({
    mutationFn: (id: string) =>
      api(`/api/documents/${id}/purge`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  const empty = useMutation({
    mutationFn: () => api("/api/documents/trash", { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (trash.isLoading) return <Loading />;
  if (trash.error) return <ErrorNote error={trash.error} />;
  const rows = trash.data?.trash ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Toolbar className="justify-between">
        <p className="text-sm" style={muted}>
          Deleted files wait here for thirty days, then go for good on their
          own. Restoring does not revive any share links the file had.
        </p>
        {rows.length > 0 ? (
          /*
            The one action in this module with nothing behind it. Everywhere
            else a delete lands in here; this is the floor, so the question
            says how many files are about to go and that nothing brings them
            back.
          */
          <ConfirmButton
            needs={{ documents: ["delete"] }}
            variant="secondary"
            danger
            title={`Delete ${rows.length} file${rows.length === 1 ? "" : "s"} for good?`}
            message={`Everything in the trash goes now rather than waiting out its thirty days. There is nothing behind this — ${rows.length === 1 ? "the file" : "the files"} cannot be restored afterwards, by you or by us.`}
            confirmLabel={`Delete ${rows.length === 1 ? "it" : "them all"}`}
            disabled={empty.isPending}
            onConfirm={() => empty.mutate()}
          >
            Empty the trash
          </ConfirmButton>
        ) : null}
      </Toolbar>

      {/* "By" is the column this screen exists for: several people share one
          store, and the first thing anybody asks of a file that has gone is
          who moved it. */}
      {rows.length === 0 ? (
        <Empty title="The trash is empty">
          Deleting a file moves it here first, so a wrong click is not a lost
          certificate.
        </Empty>
      ) : (
        <Table headers={["Name", "Kind", "Size", "Deleted", "By", "", ""]}>
          {rows.map((d) => (
            <Row key={d.id}>
              <td className="py-2 font-medium">
                <span className="flex items-center gap-(--gap-tight)">
                  <Glyph kind={kindOf(d.mimeType)} />
                  {d.name}
                </span>
              </td>
              <td style={muted}>{categoryLabel(d.category)}</td>
              <td style={muted}>{size(d.sizeBytes)}</td>
              <td style={muted}>{formatDate(d.deletedAt)}</td>
              <td style={muted}>{d.deletedByName ?? "—"}</td>
              <td className="text-right">
                <Button
                  needs={{ documents: ["delete"] }}
                  variant="secondary"
                  onClick={() => restore.mutate(d.id)}
                  disabled={restore.isPending}
                >
                  Restore
                </Button>
              </td>
              <td className="text-right">
                <ConfirmButton
                  needs={{ documents: ["delete"] }}
                  danger
                  className="text-sm link-danger"
                  title={`Delete "${d.name}" for good?`}
                  message="The file and its bytes go now instead of waiting out its thirty days, and nothing brings it back. Any share link it had died when it was deleted and does not return either."
                  confirmLabel="Delete it for good"
                  disabled={purge.isPending}
                  onConfirm={() => purge.mutate(d.id)}
                >
                  Delete forever
                </ConfirmButton>
              </td>
            </Row>
          ))}
        </Table>
      )}

      {restore.error ? <ErrorNote error={restore.error} /> : null}
      {purge.error ? <ErrorNote error={purge.error} /> : null}
      {empty.error ? <ErrorNote error={empty.error} /> : null}
    </div>
  );
}

interface UploadLink {
  id: string;
  label: string;
  folderName: string;
  expiresAt: string;
  maxFiles: number;
  maxTotalBytes: number;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
}

/**
 * Doors for outsiders to put files in — an accountant collecting receipts,
 * a customer sending artwork — without an account and without seeing
 * anything the business already holds.
 *
 * Every link is bounded from birth: it expires (thirty days unless chosen),
 * takes at most so many files and so many bytes, and closes with one click.
 * The full link is shown once, like a share link, because only its hash is
 * kept.
 */
function UploadLinks() {
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const [folderId, setFolderId] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [maxFiles, setMaxFiles] = useState("");
  const [newLink, setNewLink] = useState<string | null>(null);

  const links = useQuery({
    queryKey: ["documents", "upload-links"],
    queryFn: () =>
      api<{ uploadLinks: UploadLink[] }>("/api/documents/upload-links"),
  });
  const folders = useQuery({
    queryKey: ["documents", "folders", "all"],
    queryFn: () => api<{ folders: Folder[] }>("/api/documents/folders"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["documents", "upload-links"] });
    qc.invalidateQueries({ queryKey: ["documents/activity"] });
  };

  const create = useMutation({
    mutationFn: () =>
      api<{ uploadLink: { url: string } }>("/api/documents/upload-links", {
        method: "POST",
        body: JSON.stringify({
          label,
          folderId: folderId || undefined,
          expiresAt: expiresAt || undefined,
          maxFiles: maxFiles ? Number(maxFiles) : undefined,
        }),
      }),
    onSuccess: (made) => {
      setLabel("");
      setExpiresAt("");
      setMaxFiles("");
      setNewLink(`${window.location.origin}${made.uploadLink.url}`);
      refresh();
    },
  });

  const close = useMutation({
    mutationFn: (id: string) =>
      api(`/api/documents/upload-links/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <p className="text-sm" style={muted}>
        An upload link lets somebody outside the business put files in —
        receipts, artwork, signed paperwork — without an account. They can add
        and nothing else: never see, take or touch what is already here.
      </p>

      <Card>
        <div className="flex flex-col gap-(--gap-stack)">
          {/* These boxes were typeable for a reader; a new upload link posts
              on `documents:["update"]`. */}
          <Writable
            needs={{ documents: ["update"] }}
            className="flex flex-col gap-(--gap-stack)"
          >
            <div className="grid gap-(--gap-stack) sm:grid-cols-4">
              <Field label="Name" hint="Shown to whoever opens the link.">
                <Input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="March receipts"
                />
              </Field>
              <Field label="Files land in">
                <Select
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                >
                  <option value="">All documents</option>
                  {(folders.data?.folders ?? []).map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Expires" hint="Thirty days if left empty.">
                <Input
                  type="date"
                  value={expiresAt}
                  onChange={(e) => setExpiresAt(e.target.value)}
                />
              </Field>
              <Field label="File limit" hint="A hundred if left empty.">
                <Input
                  type="number"
                  min={1}
                  value={maxFiles}
                  onChange={(e) => setMaxFiles(e.target.value)}
                />
              </Field>
            </div>
            <Toolbar>
              <Button
                needs={{ documents: ["update"] }}
                onClick={() => create.mutate()}
                disabled={create.isPending || !label.trim()}
              >
                Create upload link
              </Button>
            </Toolbar>
          </Writable>
          {create.error ? <ErrorNote error={create.error} /> : null}

          {newLink ? (
            <div className="rounded border border-line p-(--pad-panel)">
              <p className="mb-(--gap-toolbar) text-sm">
                Copy this link now — for safety it is not kept anywhere and
                cannot be shown again. Closing it and creating a new one is the
                only redo.
              </p>
              <Toolbar>
                <code className="text-xs break-all">{newLink}</code>
                <Button
                  variant="secondary"
                  onClick={() => navigator.clipboard.writeText(newLink)}
                >
                  Copy
                </Button>
              </Toolbar>
            </div>
          ) : null}
        </div>
      </Card>

      {links.isLoading ? (
        <Loading />
      ) : links.data && links.data.uploadLinks.length > 0 ? (
        <Table headers={["Name", "Files land in", "Received", "Expires", ""]}>
          {links.data.uploadLinks.map((l) => (
            <Row key={l.id}>
              <td className="py-2 font-medium">{l.label}</td>
              <td style={muted}>{l.folderName}</td>
              <td style={muted}>
                {l.fileCount} of {l.maxFiles} files · {size(l.totalBytes)}
              </td>
              <td style={muted}>{formatDate(l.expiresAt)}</td>
              <td className="text-right">
                <Button
                  needs={{ documents: ["update"] }}
                  variant="secondary"
                  onClick={() => close.mutate(l.id)}
                  disabled={close.isPending}
                >
                  Close
                </Button>
              </td>
            </Row>
          ))}
        </Table>
      ) : (
        <Empty title="No upload links yet">
          Make one to collect files from somebody outside the business —
          everything that arrives is filed where you aimed it and written into
          the activity log.
        </Empty>
      )}
      {close.error ? <ErrorNote error={close.error} /> : null}
    </div>
  );
}

const VIEWS = [
  { id: "files", label: "Files" },
  { id: "activity", label: "Activity" },
  { id: "uplinks", label: "Upload links" },
  { id: "trash", label: "Trash" },
];

/**
 * The module's front door: the files, what happened to them, and what was
 * deleted but can still come back.
 *
 * Views rather than nav entries — the log and the trash are about the files
 * beside them, and a person mid-investigation flips between "where is it
 * now" and "what happened to it" without changing rooms.
 */
function Storage() {
  const [view, setView] = useState<"files" | "activity" | "uplinks" | "trash">(
    "files",
  );
  return (
    <Page>
      <Tabs
        tabs={VIEWS}
        active={view}
        onChange={(id) => setView(id as typeof view)}
      />
      {view === "files" ? (
        <Documents />
      ) : view === "activity" ? (
        <Activity />
      ) : view === "uplinks" ? (
        <UploadLinks />
      ) : (
        <Trash />
      )}
    </Page>
  );
}

registerScreen("documents", Storage);
