import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import {
  isLinkLocalAddress,
  isOffLimits,
  isPrivateAddress,
  mayCall,
  mayRelayTo,
  sendChecked,
  signOutbound,
} from "./outbound";

/**
 * The guard is the difference between "calls a URL the business typed" and
 * "reads the cloud metadata service with the server's own credentials", so
 * every range it claims to refuse is asserted by name.
 */
describe("isPrivateAddress", () => {
  test("refuses every private, loopback, link-local and carrier range", () => {
    for (const address of [
      "127.0.0.1",
      "127.8.8.8",
      "10.0.0.5",
      "0.0.0.0",
      "169.254.169.254", // the metadata service itself
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1", // carrier-grade NAT
      "100.127.255.254",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:127.0.0.1", // IPv4 loopback wearing an IPv6 hat
      "::ffff:7f00:1", // the same address after a URL parser normalises it
      "::ffff:c0a8:101", // 192.168.1.1, hex form
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
  });

  // Each of these was let through until 4 December 2026.
  test.each([
    ["192.0.0.1", "IETF protocol assignments"],
    ["198.18.0.1", "benchmarking"],
    ["198.19.255.254", "benchmarking, top of the /15"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.250", "multicast, top of the block"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
    ["0:0:0:0:0:0:0:1", "loopback, spelt out"],
    ["::7f00:1", "IPv4-compatible loopback"],
    ["febf::1", "link-local, top of fe80::/10"],
    ["fec0::1", "site-local"],
    ["ff02::1", "multicast"],
    ["64:ff9b::7f00:1", "NAT64 of 127.0.0.1"],
    ["64:ff9b::a9fe:a9fe", "NAT64 of the metadata service"],
    ["64:ff9b:1::1", "local-use NAT64"],
    ["2002:7f00:1::1", "6to4 of 127.0.0.1"],
    ["2002:a00:1::", "6to4 of 10.0.0.1"],
    ["::ffff:0:7f00:1", "IPv4-translated loopback"],
    ["fe80::1%eth0", "link-local with a zone"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo"],
    ["2001::1", "Teredo, shortest form"],
    ["2001:db8::1", "documentation"],
    ["2001:db8:ffff:ffff::1", "documentation, top of the /32"],
    ["100::1", "discard-only"],
    ["100::ffff:ffff:ffff:ffff", "discard-only, top of the /64"],
    ["192.0.2.0", "documentation, TEST-NET-1"],
    ["192.0.2.255", "documentation, top of TEST-NET-1"],
    ["198.51.100.0", "documentation, TEST-NET-2"],
    ["198.51.100.255", "documentation, top of TEST-NET-2"],
    ["203.0.113.0", "documentation, TEST-NET-3"],
    ["203.0.113.255", "documentation, top of TEST-NET-3"],
    ["::ffff:203.0.113.9", "documentation, in an IPv6 hat"],
  ])("refuses %s (%s)", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  test.each([
    ["198.17.255.255", "one below benchmarking"],
    ["198.20.0.1", "one above benchmarking"],
    ["192.0.1.1", "one past protocol assignments"],
    ["223.255.255.255", "one below multicast"],
    ["64:ff9b::808:808", "NAT64 of 8.8.8.8"],
    ["2002:808:808::1", "6to4 of 8.8.8.8"],
    ["fe7f::1", "one below link-local"],
    ["2001:4860:4860::8888", "a public resolver"],
    ["2001:1::1", "one past Teredo"],
    ["2001:db9::1", "one past documentation"],
    ["100:0:0:1::1", "one past discard-only"],
    ["192.0.3.0", "one past TEST-NET-1"],
    ["198.51.99.255", "one below TEST-NET-2"],
    ["198.51.101.0", "one past TEST-NET-2"],
    ["203.0.112.255", "one below TEST-NET-3"],
    ["203.0.114.0", "one past TEST-NET-3"],
  ])("allows %s (%s)", (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  test("allows the public internet", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "172.32.0.1", // one past the private range
      "100.128.0.1", // one past carrier NAT
      "2607:f8b0::1",
      "::ffff:808:808", // 8.8.8.8 in the hex form
    ]) {
      expect(isPrivateAddress(address)).toBe(false);
    }
  });
});

describe("isLinkLocalAddress", () => {
  test.each([
    "169.254.0.1",
    "169.254.169.254",
    "fe80::1",
    "febf::1",
    "fe80::1%eth0",
    "::ffff:169.254.169.254",
  ])("knows %s", (address) => {
    expect(isLinkLocalAddress(address)).toBe(true);
  });

  test.each([
    "169.253.255.255",
    "169.255.0.1",
    "fe7f::1",
    "fec0::1",
    "192.168.1.1",
    "not an address",
  ])("and that %s is not", (address) => {
    expect(isLinkLocalAddress(address)).toBe(false);
  });
});

describe("mayCall", () => {
  test("refuses what is not a URL, and schemes that are not the web", async () => {
    expect((await mayCall("not a url")).ok).toBe(false);
    expect((await mayCall("ftp://example.com/x")).ok).toBe(false);
    expect((await mayCall("file:///etc/passwd")).ok).toBe(false);
  });

  test("refuses plain http unless the business said it knows", async () => {
    const refused = await mayCall("http://93.184.216.34/hook");
    expect(refused.ok).toBe(false);
    const allowed = await mayCall("http://93.184.216.34/hook", {
      allowInsecure: true,
    });
    expect(allowed.ok).toBe(true);
  });

  test("refuses a literal private address, in both versions", async () => {
    for (const url of [
      "https://127.0.0.1/hook",
      "https://10.1.2.3/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://[fd00::1]/hook",
    ]) {
      const verdict = await mayCall(url);
      expect(verdict.ok).toBe(false);
    }
  });

  test("resolves a name and judges the address, not the spelling", async () => {
    // localhost is the classic honest-check bypass: the string looks like a
    // name, the address is loopback.
    const verdict = await mayCall("https://localhost/hook");
    expect(verdict.ok).toBe(false);
  });

  test("refuses a name when any address it resolves to is private", async () => {
    const resolve = async () => ["93.184.216.34", "10.0.0.7"];
    const verdict = await mayCall("https://mixed.example/hook", { resolve });
    expect(verdict.ok).toBe(false);
    // The private one last, and first: the order is the resolver's to choose.
    const reversed = await mayCall("https://mixed.example/hook", {
      resolve: async () => ["::1", "93.184.216.34"],
    });
    expect(reversed.ok).toBe(false);
  });

  test("allows a name whose every address is public", async () => {
    const verdict = await mayCall("https://public.example/hook", {
      resolve: async () => ["93.184.216.34", "2606:2800:220:1::1"],
    });
    expect(verdict.ok).toBe(true);
  });

  test("refuses a name that resolves to nothing", async () => {
    const verdict = await mayCall("https://nothing.example/hook", {
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(verdict.ok).toBe(false);
  });

  test("allows a public address", async () => {
    const verdict = await mayCall("https://93.184.216.34/hook");
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.address).toBe("93.184.216.34");
  });
});

describe("signOutbound", () => {
  test("covers the timestamp and the body, verifiably", () => {
    const header = signOutbound("whsec_test", 1_700_000_000, '{"a":1}');
    expect(header).toBe(
      `t=1700000000,v1=${createHmac("sha256", "whsec_test")
        .update('1700000000.{"a":1}')
        .digest("hex")}`,
    );
  });

  test("a different body is a different signature", () => {
    expect(signOutbound("s", 1, "x")).not.toBe(signOutbound("s", 1, "y"));
    expect(signOutbound("s", 1, "x")).not.toBe(signOutbound("s", 2, "x"));
  });
});

/**
 * A mail relay may sit on loopback or the office network, which a webhook may
 * not; it may never sit where the metadata service does.
 */
describe("mayRelayTo", () => {
  const as = (...addresses: string[]) => ({
    resolve: async () => addresses,
  });

  test("allows public, private and loopback relays", async () => {
    for (const address of ["93.184.216.34", "10.0.0.25", "127.0.0.1"]) {
      expect((await mayRelayTo("mail.example", as(address))).ok).toBe(true);
    }
    expect((await mayRelayTo("127.0.0.1")).ok).toBe(true);
    expect((await mayRelayTo("[::1]")).ok).toBe(true);
  });

  test("refuses link-local, unspecified, multicast and broadcast", async () => {
    for (const address of [
      "169.254.169.254",
      "fe80::1",
      "::ffff:169.254.169.254",
      "0.0.0.0",
      "::",
      "224.0.0.1",
      "255.255.255.255",
      "ff02::1",
    ]) {
      const verdict = await mayRelayTo(address);
      expect({ address, ok: verdict.ok }).toEqual({ address, ok: false });
      expect((await mayRelayTo("mail.example", as(address))).ok).toBe(false);
    }
  });

  test("refuses a name when any address it resolves to is refused", async () => {
    const verdict = await mayRelayTo(
      "mixed.example",
      as("93.184.216.34", "169.254.169.254"),
    );
    expect(verdict.ok).toBe(false);
  });

  test("refuses a name that resolves to nothing", async () => {
    const verdict = await mayRelayTo("nothing.example", {
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(verdict.ok).toBe(false);
  });

  test("hands back the address it judged, for the caller to connect to", async () => {
    const verdict = await mayRelayTo("mail.example", as("10.0.0.25"));
    expect(verdict).toEqual({
      ok: true,
      address: "10.0.0.25",
      addresses: ["10.0.0.25"],
    });
  });
});

/**
 * The rule shared by everything allowed inside the network: the metadata
 * service is off limits in every spelling that can reach it.
 */
describe("isOffLimits", () => {
  test("refuses metadata, link-local in every wrapping, and nowhere", () => {
    for (const address of [
      "169.254.169.254",
      "100.100.100.200", // metadata in carrier-NAT space
      "168.63.129.16", // metadata on a public address
      "fd00:ec2::254", // metadata in unique-local IPv6
      "fd00:ec2:0:0:0:0:0:254",
      "::ffff:100.100.100.200",
      "fe80::1",
      "febf::1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe", // NAT64
      "2002:a9fe:a9fe::1", // 6to4
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "0.0.0.0",
      "::",
      "::0",
      "224.0.0.1",
      "255.255.255.255",
      "ff02::1",
    ]) {
      expect({ address, off: isOffLimits(address) }).toEqual({
        address,
        off: true,
      });
    }
  });

  test("allows public, private, loopback and unique-local", () => {
    for (const address of [
      "93.184.216.34",
      "10.0.0.25",
      "192.168.1.50",
      "127.0.0.1",
      "100.64.0.1",
      "::1",
      "fd00::50",
      "2606:2800:220:1::1",
    ]) {
      expect({ address, off: isOffLimits(address) }).toEqual({
        address,
        off: false,
      });
    }
  });
});

/**
 * The send goes where the check looked. Each test serves on loopback and
 * names it by a name no resolver answers (`.invalid` is reserved for that),
 * so a sender that asked DNS again would fail rather than arrive.
 */
describe("sendChecked", () => {
  const loopback = {
    ok: true as const,
    address: "127.0.0.1",
    addresses: ["127.0.0.1"],
  };

  test("connects to the judged address and keeps the name in Host", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) =>
        Response.json({
          host: req.headers.get("host"),
          body: await req.text(),
          signed: req.headers.get("x-signed"),
        }),
    });
    const answer = await sendChecked(
      `http://hooks.invalid:${server.port}/deal-won?x=1`,
      { method: "POST", headers: { "x-signed": "yes" }, body: "hello" },
      loopback,
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      host: `hooks.invalid:${server.port}`,
      body: "hello",
      signed: "yes",
    });
  });

  test("never resolves the name again, even when the answer would change", async () => {
    // The rebinding shape: a public answer for the check, loopback after.
    let asked = 0;
    const resolve = async () =>
      ++asked === 1 ? ["93.184.216.34"] : ["127.0.0.1"];
    const checked = await mayCall("http://rebind.invalid:9/", {
      allowInsecure: true,
      resolve,
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    let reached = false;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        reached = true;
        return new Response("the second answer");
      },
    });
    const sent = sendChecked(
      `http://rebind.invalid:${server.port}/`,
      { signal: AbortSignal.timeout(500) },
      checked,
    );
    // It went for the judged address, which is not this server.
    await expect(sent).rejects.toBeDefined();
    expect(reached).toBe(false);
    expect(asked).toBe(1);
  });

  test("does not follow a redirect", async () => {
    let followed = false;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        if (new URL(req.url).pathname === "/inside") followed = true;
        return new Response(null, {
          status: 302,
          headers: { location: "/inside" },
        });
      },
    });
    const answer = await sendChecked(
      `http://hooks.invalid:${server.port}/`,
      {},
      loopback,
    );
    expect(answer.status).toBe(302);
    expect(answer.headers.get("location")).toBe("/inside");
    expect(followed).toBe(false);
  });

  test("gives up when the signal says so", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}),
    });
    const started = Date.now();
    const sent = sendChecked(
      `http://hooks.invalid:${server.port}/`,
      { signal: AbortSignal.timeout(300) },
      loopback,
    );
    await expect(sent).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a reader can stop early and the rest is not held", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("x".repeat(1_000_000)),
    });
    const answer = await sendChecked(
      `http://hooks.invalid:${server.port}/`,
      {},
      loopback,
    );
    const reader = answer.body?.getReader();
    const first = await reader?.read();
    expect(first?.value?.length).toBeGreaterThan(0);
    await reader?.cancel();
  });

  test("https names the host in the handshake, not the address", async () => {
    // The name a client asks for travels in the clear in its first message,
    // so a plain socket can read it without a certificate to answer with.
    let hello = "";
    const server = createServer((socket) => {
      socket.on("data", (data) => {
        hello += data.toString("latin1");
        socket.destroy();
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    try {
      await sendChecked(
        `https://hooks.invalid:${port}/`,
        { signal: AbortSignal.timeout(2_000) },
        loopback,
      ).catch(() => {});
      expect(hello).toContain("hooks.invalid");
    } finally {
      server.close();
    }
  });
});
