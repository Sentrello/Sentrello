import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-documents/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The documents module: the files a business keeps, who touched them, the
 * links that let somebody outside put files in, and the trash.
 *
 * What matters on it is mostly dates and counts — which certificate lapsed,
 * how full the disk is, how many files a link has taken — so those are read
 * back, with what each button sends.
 */
let server = serve({});
afterEach(() => server.restore());

function doc(over: Record<string, unknown>) {
  return {
    id: "d1",
    name: "Public liability.pdf",
    category: "insurance",
    expiresOn: "2026-11-30T00:00:00.000Z",
    sizeBytes: 2_400_000,
    mimeType: "application/pdf",
    notes: null,
    folderId: null,
    contactId: null,
    contactName: null,
    expiry: { state: "expired", daysRemaining: -5 },
    lockedBy: null,
    lockedByName: null,
    lockedByMe: false,
    ...over,
  };
}

function listing(documents: unknown[], extra: Record<string, unknown> = {}) {
  return {
    documents,
    total: documents.length,
    folders: [{ id: "f1", name: "Vans", parentId: null }],
    breadcrumb: [],
    expiredCount: 1,
    expiringCount: 2,
    disk: null,
    ...extra,
  };
}

function routes(documents: unknown[], extra: Record<string, unknown> = {}) {
  return {
    "/api/documents": listing(documents, extra),
    "/api/profile/columns": { columns: {} },
    "/api/documents/folders": {
      folders: [{ id: "f1", name: "Vans", parentId: null }],
    },
    "/api/contacts": {
      contacts: [{ id: "c1", name: "Harbour Bakery" }],
      more: false,
    },
  };
}

test("the tiles say what lapsed, how big each file is, and what is in a folder", async () => {
  server = serve(
    routes([
      doc({}),
      doc({
        id: "d2",
        name: "Gas safe.png",
        mimeType: "image/png",
        sizeBytes: 900,
        expiry: { state: "expiring", daysRemaining: 1 },
      }),
    ]),
  );
  const screen = await draw("documents");
  const text = screen.text();
  expect(text).toContain("1 expired");
  expect(text).toContain("2 expiring soon");
  expect(text).toContain("Vans");
  expect(text).toContain("2.3 MB");
  expect(text).toContain("900 B");
  expect(text).toContain("expired 5 days ago");
  expect(text).toContain("1 day left");
  screen.stop();
});

test("a nearly full disk says where uploads stop", async () => {
  server = serve(
    routes([], {
      folders: [],
      disk: {
        usedPercent: 91,
        fullAtPercent: 95,
        warnAtPercent: 90,
        state: "nearly-full",
      },
    }),
  );
  const screen = await draw("documents");
  expect(screen.text()).toContain("The disk is 91% full. Uploads stop at 95%");
  expect(screen.text()).toContain("Nothing filed here yet");
  screen.stop();
});

test("the list shows who a file is for and who has it open", async () => {
  server = serve(
    routes([
      doc({
        notes: "Renews each spring",
        contactName: "Harbour Bakery",
        lockedBy: "u2",
        lockedByName: "Sol",
      }),
    ]),
  );
  const screen = await draw("documents");
  await press("List", screen.node);
  const text = screen.text();
  expect(text).toContain("Renews each spring");
  expect(text).toContain("For Harbour Bakery");
  expect(text).toContain("Open with Sol");
  expect(text).toContain("Nov 30, 2026");
  screen.stop();
});

test("chosen files can be renamed, moved, duplicated and deleted", async () => {
  server = serve({
    ...routes([doc({}), doc({ id: "d2", name: "Van MOT.pdf" })]),
    "PATCH /api/documents/d1": {},
    "PATCH /api/documents/d2": {},
    "POST /api/documents/d1/copy": {},
    "POST /api/documents/d2/copy": {},
    "DELETE /api/documents/d1": {},
    "DELETE /api/documents/d2": {},
  });
  const screen = await draw("documents");
  await press("List", screen.node);
  const tick = (name: string) =>
    act(() =>
      screen.node
        .querySelector<HTMLInputElement>(`[aria-label="Choose ${name}"]`)
        ?.click(),
    );
  tick("Public liability.pdf");
  expect(screen.text()).toContain("1 chosen");

  await press("Edit", screen.node);
  type(field("Name", screen.node), "Liability 2026.pdf");
  await press("Save", screen.node);
  const renamed = server.calls.find((c) => c.method === "PATCH");
  expect(JSON.parse(renamed?.body ?? "{}")).toEqual({
    name: "Liability 2026.pdf",
    contactId: null,
  });

  tick("Public liability.pdf");
  tick("Van MOT.pdf");
  expect(screen.text()).toContain("2 chosen");
  // Editing and sharing are for one file at a time.
  expect(button("Edit", screen.node)).toBeUndefined();
  await press("Move", screen.node);
  choose(field<HTMLSelectElement>("Move 2 into", screen.node), "f1");
  const move = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Move",
  );
  await act(async () => move.at(-1)?.click());
  await settle();
  const moved = server.calls.filter(
    (c) => c.method === "PATCH" && c.body?.includes("folderId"),
  );
  expect(moved.map((c) => [c.path, JSON.parse(c.body ?? "{}")])).toEqual([
    ["/api/documents/d1", { folderId: "f1" }],
    ["/api/documents/d2", { folderId: "f1" }],
  ]);

  tick("Public liability.pdf");
  await press("Duplicate", screen.node);
  expect(server.calls.some((c) => c.path === "/api/documents/d1/copy")).toBe(
    true,
  );
  tick("Public liability.pdf");
  await press("Delete", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/documents/d1" }),
  );
  screen.stop();
});

test("a new folder is made inside the one being looked at", async () => {
  server = serve({ ...routes([]), "POST /api/documents/folders": {} });
  const screen = await draw("documents");
  await press("New folder", screen.node);
  type(field("Folder name", screen.node), "Certificates");
  await press("Create", screen.node);
  const made = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    name: "Certificates",
    parentId: null,
  });
  screen.stop();
});

test("a text file opens in an editor that saves, and can be locked", async () => {
  server = serve({
    ...routes([
      doc({
        id: "t1",
        name: "notes.txt",
        mimeType: "text/plain",
        expiry: { state: "none", daysRemaining: null },
      }),
    ]),
    "/api/documents/t1/text": { text: "Gate code 1234" },
    "PUT /api/documents/t1/text": {},
    "POST /api/documents/t1/lock": {},
    "/api/documents/t1/versions": {
      versions: [
        {
          id: "v1",
          replacedAt: "2026-11-01T00:00:00.000Z",
          replacedByName: "Sol",
          sizeBytes: 12,
        },
      ],
    },
    "POST /api/documents/t1/versions/v1/restore": {},
  });
  const screen = await draw("documents");
  await press("List", screen.node);
  // The name is drawn beside its kind's glyph, so the button reads "TXTnotes.txt".
  const name = [...screen.node.querySelectorAll("button")].find((b) =>
    b.textContent?.endsWith("notes.txt"),
  );
  await act(async () => name?.click());
  await settle();
  const box = screen.node.querySelector("textarea");
  if (!box) throw new Error("no editor");
  expect(box.value).toBe("Gate code 1234");
  expect(screen.text()).toContain("Saved");
  type(box, "Gate code 9876");
  expect(screen.text()).toContain("Unsaved changes");
  await press("Save", screen.node);
  const saved = server.calls.find((c) => c.method === "PUT");
  expect(JSON.parse(saved?.body ?? "{}")).toEqual({ text: "Gate code 9876" });

  expect(screen.text()).toContain("Earlier versions");
  await press("Restore", screen.node);
  expect(
    server.calls.some(
      (c) => c.path === "/api/documents/t1/versions/v1/restore",
    ),
  ).toBe(true);

  await press("Lock while I work", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "POST", path: "/api/documents/t1/lock" }),
  );
  await press("Close", screen.node);
  expect(screen.node.querySelector("textarea")).toBeNull();
  screen.stop();
});

test("a share link is made with its limits, shown once, and revocable", async () => {
  server = serve({
    ...routes([
      doc({
        mimeType: "application/zip",
        expiry: { state: "valid", daysRemaining: 40 },
      }),
    ]),
    "/api/documents/d1/shares": {
      shares: [
        {
          id: "s1",
          hasPassword: true,
          expiresAt: null,
          mode: "view",
          maxDownloads: 5,
          downloadCount: 2,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    },
    "POST /api/documents/d1/shares": { share: { url: "/s/abc" } },
    "DELETE /api/documents/shares/s1": {},
  });
  const screen = await draw("documents");
  await press("List", screen.node);
  act(() =>
    screen.node
      .querySelector<HTMLInputElement>(
        '[aria-label="Choose Public liability.pdf"]',
      )
      ?.click(),
  );
  await press("Share", screen.node);
  await settle();
  const text = screen.text();
  expect(text).toContain("view only");
  expect(text).toContain("2 of 5");

  type(field("Password", screen.node), "hunter22");
  type(field("Download limit", screen.node), "3");
  await press("Create link", screen.node);
  const made = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    password: "hunter22",
    mode: "download",
    maxDownloads: 3,
  });
  expect(screen.text()).toContain("http://localhost/s/abc");

  await press("Revoke", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/documents/shares/s1",
    }),
  );
  screen.stop();
});

test("the activity log names who did what to which file", async () => {
  server = serve({
    ...routes([]),
    "/api/documents/activity": {
      activity: [
        {
          id: "a1",
          at: "2026-11-02T00:00:00.000Z",
          action: "renamed",
          documentName: "Lease.pdf",
          actorName: "Sol",
          detail: { from: "scan.pdf", to: "Lease.pdf" },
        },
        {
          id: "a2",
          at: "2026-11-03T00:00:00.000Z",
          action: "share.downloaded",
          documentName: "Lease.pdf",
          actorName: null,
          detail: { ip: "203.0.113.9" },
        },
      ],
      total: 2,
    },
  });
  const screen = await draw("documents");
  await press("Activity", screen.node);
  const text = screen.text();
  expect(text).toContain("scan.pdf → Lease.pdf");
  expect(text).toContain("Someone with the link");
  expect(text).toContain("Downloaded by link");
  expect(text).toContain("from 203.0.113.9");
  screen.stop();
});

test("an upload link is made by name and closed by a press", async () => {
  server = serve({
    ...routes([]),
    "/api/documents/upload-links": {
      uploadLinks: [
        {
          id: "u1",
          label: "March receipts",
          folderName: "Vans",
          expiresAt: "2026-12-31T00:00:00.000Z",
          maxFiles: 100,
          maxTotalBytes: 1e9,
          fileCount: 4,
          totalBytes: 2048,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
    "POST /api/documents/upload-links": { uploadLink: { url: "/u/xyz" } },
    "DELETE /api/documents/upload-links/u1": {},
  });
  const screen = await draw("documents");
  await press("Upload links", screen.node);
  expect(screen.text()).toContain("4 of 100 files · 2 KB");
  expect(button("Create upload link", screen.node)?.disabled).toBe(true);
  type(field("Name", screen.node), "April receipts");
  choose(field<HTMLSelectElement>("Files land in", screen.node), "f1");
  await press("Create upload link", screen.node);
  const made = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    label: "April receipts",
    folderId: "f1",
  });
  expect(screen.text()).toContain("http://localhost/u/xyz");
  await press("Close", screen.node);
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(true);
  screen.stop();
});

test("the trash restores one, forgets one, or empties after asking", async () => {
  server = serve({
    ...routes([]),
    "/api/documents/trash": {
      trash: [
        {
          id: "x1",
          name: "Old quote.pdf",
          category: "other",
          sizeBytes: 5000,
          mimeType: "application/pdf",
          deletedAt: "2026-11-20T00:00:00.000Z",
          deletedByName: "Sol",
        },
        {
          id: "x2",
          name: "Blurry.jpg",
          category: "other",
          sizeBytes: null,
          mimeType: "image/jpeg",
          deletedAt: "2026-11-21T00:00:00.000Z",
          deletedByName: null,
        },
      ],
    },
    "POST /api/documents/x1/restore": {},
    "DELETE /api/documents/x2/purge": {},
    "DELETE /api/documents/trash": {},
  });
  const screen = await draw("documents");
  await press("Trash", screen.node);
  expect(screen.text()).toContain("Old quote.pdf");
  expect(screen.text()).toContain("Sol");

  const restores = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Restore",
  );
  await act(async () => restores[0]?.click());
  await settle();
  expect(server.calls.some((c) => c.path === "/api/documents/x1/restore")).toBe(
    true,
  );

  const forever = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Delete forever",
  );
  await act(async () => forever[1]?.click());
  expect(document.body.textContent).toContain('Delete "Blurry.jpg" for good?');
  await press("Delete it for good");
  expect(server.calls.some((c) => c.path === "/api/documents/x2/purge")).toBe(
    true,
  );

  await press("Empty the trash", screen.node);
  expect(document.body.textContent).toContain("Delete 2 files for good?");
  await press("Delete them all");
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/documents/trash" }),
  );
  screen.stop();
});

test("an empty trash and no upload links say what each is for", async () => {
  server = serve({
    ...routes([]),
    "/api/documents/trash": { trash: [] },
    "/api/documents/upload-links": { uploadLinks: [] },
    "/api/documents/activity": { activity: [], total: 0 },
  });
  const screen = await draw("documents");
  await press("Trash", screen.node);
  expect(screen.text()).toContain("The trash is empty");
  await press("Upload links", screen.node);
  expect(screen.text()).toContain("No upload links yet");
  await press("Activity", screen.node);
  expect(screen.text()).toContain("No activity yet");
  screen.stop();
});
