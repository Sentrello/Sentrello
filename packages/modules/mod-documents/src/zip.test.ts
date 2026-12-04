import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, uniqueNames, zipStream } from "./zip";

/** The stream, collected — the tests hand the result to a real unzip. */
async function zipped(
  entries: { name: string; data: Blob; modified?: Date }[],
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(zipStream(entries)).arrayBuffer());
}

/**
 * The archive is checked by a real unzip, not by reading the bytes back with
 * the code that wrote them.
 *
 * A hand-written format tested against itself proves the writer agrees with
 * the writer. What matters is whether the customer can open the folder they
 * downloaded, and the only witness for that is a program nobody here wrote.
 */

test("crc32 matches the known value for a known string", () => {
  // The value every CRC-32 implementation is checked against.
  expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
});

test("crc32 fed chunk by chunk agrees with one pass", () => {
  // The streaming writer computes it across whatever chunks the disk hands
  // over; a seam between chunks must not change the answer.
  const bytes = new TextEncoder().encode("123456789");
  const partway = crc32(bytes.slice(0, 4));
  expect(crc32(bytes.slice(4), partway)).toBe(0xcbf43926);
});

test("a real unzip can list and extract what we wrote", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sentrello-zip-"));
  const archive = join(dir, "folder.zip");

  const bytes = await zipped([
    { name: "notes.txt", data: new Blob(["public liability"]) },
    {
      name: "certificates/gas-safe.txt",
      data: new Blob(["expires 2027-03-01"]),
    },
    // Bytes that are not text, because a zip that only survives ASCII is a zip
    // that mangles every PDF in the folder.
    {
      name: "scan.bin",
      data: new Blob([new Uint8Array([0, 1, 2, 250, 251, 255])]),
    },
  ]);
  await Bun.write(archive, bytes);

  const listed = await new Response(
    Bun.spawn(["unzip", "-Z1", archive]).stdout,
  ).text();
  expect(listed.split("\n").filter(Boolean).sort()).toEqual([
    "certificates/gas-safe.txt",
    "notes.txt",
    "scan.bin",
  ]);

  const extracted = await new Response(
    Bun.spawn(["unzip", "-p", archive, "certificates/gas-safe.txt"]).stdout,
  ).text();
  expect(extracted).toBe("expires 2027-03-01");

  const raw = await new Response(
    Bun.spawn(["unzip", "-p", archive, "scan.bin"]).stdout,
  ).bytes();
  expect([...raw]).toEqual([0, 1, 2, 250, 251, 255]);

  // unzip -t is the format's own verdict: headers, sizes and every CRC.
  const test = Bun.spawn(["unzip", "-t", archive]);
  expect(await test.exited).toBe(0);
});

test("an empty folder produces an archive with nothing in it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sentrello-zip-"));
  const archive = join(dir, "empty.zip");
  await Bun.write(archive, await zipped([]));

  // What a customer gets when they download a folder they have not filled
  // yet. unzip calls an empty archive a warning rather than an error, so the
  // claim here is the one that matters: it parses, and it holds nothing.
  const listed = await new Response(
    Bun.spawn(["unzip", "-Z1", archive], { stderr: "pipe" }).stdout,
  ).text();
  // unzip says so in its own words rather than listing nothing at all.
  expect(listed.trim()).toBe("Empty zipfile.");
});

test("two files with the same name both survive the archive", () => {
  expect(
    uniqueNames(["scan.pdf", "scan.pdf", "scan.pdf", "notes", "notes"]),
  ).toEqual(["scan.pdf", "scan (1).pdf", "scan (2).pdf", "notes", "notes (1)"]);
  // Case is not a difference a file system can be trusted to keep.
  expect(uniqueNames(["Scan.pdf", "scan.pdf"])).toEqual([
    "Scan.pdf",
    "scan (1).pdf",
  ]);
});
