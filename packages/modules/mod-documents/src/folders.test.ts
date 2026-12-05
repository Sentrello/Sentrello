import { expect, test } from "bun:test";
import {
  archivePath,
  canMove,
  descendants,
  type FolderRow,
  pathTo,
  tree,
} from "./folders";

const rows: FolderRow[] = [
  { id: "work", name: "Work", parentId: null },
  { id: "admin", name: "Admin", parentId: null },
  { id: "certs", name: "Certificates", parentId: "admin" },
  { id: "gas", name: "Gas", parentId: "certs" },
  { id: "jobs", name: "Jobs", parentId: "work" },
];

test("the tree comes back in name order at every level", () => {
  const roots = tree(rows);
  expect(roots.map((r) => r.name)).toEqual(["Admin", "Work"]);
  expect(roots[0]?.children.map((c) => c.name)).toEqual(["Certificates"]);
  expect(roots[0]?.children[0]?.children.map((c) => c.name)).toEqual(["Gas"]);
});

test("a folder whose parent is missing still appears", () => {
  // Nothing should create this, but a file store that silently hides a folder
  // full of documents is worse than one that shows an odd-looking root.
  const orphaned = tree([{ id: "x", name: "Lost", parentId: "gone" }]);
  expect(orphaned.map((r) => r.name)).toEqual(["Lost"]);
});

test("the breadcrumb runs from the root down", () => {
  expect(pathTo(rows, "gas").map((f) => f.name)).toEqual([
    "Admin",
    "Certificates",
    "Gas",
  ]);
  expect(pathTo(rows, null)).toEqual([]);
});

test("a ring in the data does not hang the breadcrumb", () => {
  // Not reachable through the API — `canMove` is what stops it — but a walk
  // that loops forever takes the whole server with it, so it stops itself.
  const looped: FolderRow[] = [
    { id: "a", name: "A", parentId: "b" },
    { id: "b", name: "B", parentId: "a" },
  ];
  expect(
    pathTo(looped, "a")
      .map((f) => f.name)
      .sort(),
  ).toEqual(["A", "B"]);
});

test("descendants are the folder and everything under it", () => {
  expect(descendants(rows, "admin").sort()).toEqual(["admin", "certs", "gas"]);
  expect(descendants(rows, "gas")).toEqual(["gas"]);
});

test("a folder cannot be moved inside itself or its own children", () => {
  expect(canMove(rows, "admin", null)).toBe(true);
  expect(canMove(rows, "admin", "work")).toBe(true);
  expect(canMove(rows, "admin", "admin")).toBe(false);
  expect(canMove(rows, "admin", "gas")).toBe(false);
});

test("archive paths are relative to the folder being downloaded", () => {
  // Downloading Admin should produce Certificates/Gas/cert.pdf, not
  // Admin/Certificates/Gas/cert.pdf — the folder is the archive.
  expect(archivePath(rows, "gas", "admin", "cert.pdf")).toBe(
    "Certificates/Gas/cert.pdf",
  );
  expect(archivePath(rows, "admin", "admin", "notes.txt")).toBe("notes.txt");
  expect(archivePath(rows, "gas", null, "cert.pdf")).toBe(
    "Admin/Certificates/Gas/cert.pdf",
  );
  expect(archivePath(rows, null, null, "loose.pdf")).toBe("loose.pdf");
});

/**
 * A name is somebody's typing, and an archive entry name is a path.
 *
 * Whoever extracts a zip decides what its entry names mean, and plenty of
 * extractors join the name onto a destination directory and write wherever it
 * points. Two names reach `archivePath` and both are typed by a person: a
 * document is renamed to any non-empty string, and on a public upload link the
 * name is a stranger's — a multipart part's `filename`, with no browser file
 * picker to take the basename off it.
 *
 * The folder route already refused a `/` in those words, "would come out of an
 * archive as two folders nobody created", and let `..` through. Right reason,
 * wrong character.
 *
 * The assertions are about the property rather than the exact spelling: an entry
 * may not carry a separator and may not be a dot-only segment. Pinning the
 * cosmetic output would make a kinder replacement character a failing test.
 */
function cannotEscape(path: string) {
  for (const segment of path.split("/")) {
    expect(segment).not.toBe("..");
    expect(segment).not.toBe(".");
    expect(segment).not.toBe("");
    expect(segment).not.toContain("\\");
  }
}

test("a document named like a path cannot escape the archive", () => {
  const rows: FolderRow[] = [{ id: "f1", name: "Scans", parentId: null }];
  const escaping = archivePath(
    rows,
    "f1",
    null,
    "../../../../.ssh/authorized_keys",
  );
  cannotEscape(escaping);
  // One segment under the folder somebody asked for, not five.
  expect(escaping.split("/")).toHaveLength(2);
  expect(escaping.startsWith("Scans/")).toBe(true);

  const absolute = archivePath(rows, "f1", null, "/etc/cron.d/x");
  cannotEscape(absolute);
  expect(absolute.split("/")).toHaveLength(2);
});

test("a folder named .. cannot either", () => {
  const rows: FolderRow[] = [
    { id: "a", name: "..", parentId: null },
    { id: "b", name: "..", parentId: "a" },
  ];
  const path = archivePath(rows, "b", null, "scan.pdf");
  cannotEscape(path);
  expect(path).toBe("unnamed/unnamed/scan.pdf");
});

test("a backslash is a separator too, wherever it is extracted", () => {
  const rows: FolderRow[] = [{ id: "f1", name: "Scans", parentId: null }];
  const path = archivePath(rows, "f1", null, "..\\..\\x.pdf");
  cannotEscape(path);
  expect(path).toBe("Scans/x.pdf");
});

/** And a name that is only dots or only separators still names something. */
test("a name that sanitises away becomes unnamed rather than empty", () => {
  const rows: FolderRow[] = [];
  expect(archivePath(rows, null, null, "...")).toBe("unnamed");
  expect(archivePath(rows, null, null, "///")).toBe("unnamed");
});

/**
 * What must not change: an archive of real documents still reads like one.
 * Stripping everything outside `[A-Za-z0-9._-]` is right for a filesystem key
 * and would turn this into mojibake for no safety gained.
 */
test("an ordinary name keeps its spaces, accents and punctuation", () => {
  const rows: FolderRow[] = [{ id: "f1", name: "Reçus 2026", parentId: null }];
  expect(archivePath(rows, "f1", null, "Reçu — Q3 (final).pdf")).toBe(
    "Reçus 2026/Reçu — Q3 (final).pdf",
  );
});
