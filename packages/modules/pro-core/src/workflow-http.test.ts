import { expect, test } from "bun:test";
import { mayCall } from "@sentrello/module-sdk";
import { callOut } from "./workflow-http";

/**
 * The check that stops an automation being used to read this server's own
 * network.
 *
 * A URL is typed by somebody with permission to write automations, and the
 * request goes out from a machine that can reach the database, the other
 * containers and — on a cloud host — a metadata service that hands out
 * credentials to anything asking from the right place. "Only an admin can
 * configure it" is not an answer: an admin account is exactly what somebody who
 * has phished their way in is using.
 */

test("a public https address is allowed", async () => {
  const allowed = await mayCall("https://example.com/hooks/deal-won");
  expect(allowed.ok).toBe(true);
});

test("loopback is refused, however it is written", async () => {
  for (const url of [
    "https://127.0.0.1/admin",
    "https://127.1/admin",
    "https://[::1]/admin",
    "https://[::ffff:127.0.0.1]/admin",
  ]) {
    const refused = await mayCall(url);
    expect(refused.ok).toBe(false);
  }
});

/**
 * The one that matters most on a cloud host.
 *
 * 169.254.169.254 answers with credentials to anything on the machine, and an
 * automation calling it would be on the machine.
 */
test("the metadata address is refused", async () => {
  const refused = await mayCall("https://169.254.169.254/latest/meta-data/");
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.why).toContain("own network");
});

test("every private range is refused", async () => {
  for (const address of [
    "10.0.0.5",
    "172.16.4.1",
    "172.31.255.254",
    "192.168.1.1",
    "100.64.0.1",
    "0.0.0.0",
  ]) {
    const refused = await mayCall(`https://${address}/`);
    expect(refused.ok).toBe(false);
  }
});

test("addresses that are not private are not refused", async () => {
  for (const address of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.0.1"]) {
    const allowed = await mayCall(`https://${address}/`);
    expect(allowed.ok).toBe(true);
  }
});

/**
 * A name is resolved and the address it resolves to is judged.
 *
 * Refusing `127.0.0.1` while allowing a domain that points at it would be a
 * check that only stops the honest — and "localtest.me" style domains resolving
 * to loopback are a five-second search away.
 */
test("a name that points at loopback is refused", async () => {
  const refused = await mayCall("https://localhost/admin");
  expect(refused.ok).toBe(false);
});

test("a name that resolves to nothing is refused rather than attempted", async () => {
  const refused = await mayCall(
    "https://this-name-does-not-exist-at-all.invalid/",
  );
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.why).toContain("does not resolve");
});

/**
 * Plain http is refused unless somebody says otherwise, because a webhook
 * carrying business data over it can be read by anything on the path.
 */
test("http is refused by default and allowed on request", async () => {
  const refused = await mayCall("http://example.com/hook");
  expect(refused.ok).toBe(false);
  const allowed = await mayCall("http://example.com/hook", {
    allowInsecure: true,
  });
  expect(allowed.ok).toBe(true);
});

test("something that is not a web address at all is refused", async () => {
  for (const url of ["file:///etc/passwd", "not a url", "ftp://example.com/"]) {
    const refused = await mayCall(url);
    expect(refused.ok).toBe(false);
  }
});

/** Nothing is sent anywhere in these: the sender is a stand-in. */
test("a call that works reports what came back", async () => {
  const done = await callOut(
    { url: "https://example.com/hook", body: '{"deal":"won"}' },
    async () => new Response("thanks", { status: 200 }),
  );
  expect(done.status).toBe("done");
  if (done.status === "done") {
    expect(done.output.status).toBe(200);
    expect(done.output.body).toBe("thanks");
  }
});

/**
 * The other end saying no is the automation failing, and says so.
 *
 * Treating any answer as success because a request was made is an automation
 * that reports it told the warehouse every time the warehouse said no.
 */
test("a server that refuses makes the step fail", async () => {
  const failed = await callOut(
    { url: "https://example.com/hook" },
    async () => new Response("nope", { status: 403 }),
  );
  expect(failed.status).toBe("failed");
  if (failed.status === "failed") expect(failed.detail).toContain("403");
});

test("a private address never reaches the sender at all", async () => {
  let asked = false;
  const failed = await callOut({ url: "https://10.0.0.1/hook" }, async () => {
    asked = true;
    return new Response("", { status: 200 });
  });
  expect(failed.status).toBe("failed");
  expect(asked).toBe(false);
});

/**
 * An answer is read as far as the log keeps, and no further.
 *
 * The whole body was read and then cut to size, so a server that answered
 * with forty megabytes had all forty held in memory first, on the machine
 * every other screen runs on.
 */
test("a huge answer is read only as far as the log keeps", async () => {
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  let sent = 0;
  const flood = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 40 * 1024 * 1024) return controller.close();
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const done = await callOut(
    { url: "https://example.com/hook" },
    async () => new Response(flood, { status: 200 }),
  );
  expect(done.status).toBe("done");
  if (done.status === "done") {
    expect(String(done.output.body)).toHaveLength(8_000);
  }
  expect(sent).toBeLessThan(1024 * 1024);
});
