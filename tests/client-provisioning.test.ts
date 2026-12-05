import type { Express, Request, Response as ExpressResponse } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing, registerClientProvisioningRoutes } from "../server/_core/clientProvisioning";

const USER_ID = "a05465a9-b634-4fa3-a76c-6f38d03dca32";
const KEY = "hysteria2://fixture-only@example.test:443/?sni=example.test#Personal";
const DEPLOYED_PRIMARY = "https://api.sociocyber.site";
const PRIMARY = "https://api-s1.sociocyber.site";
const RESERVE = "https://api-s2.sociocyber.site";
const THIRD = "https://api-s3.sociocyber.site";
const API_KEY = "test-only-provider-key";
const resultFor = (serverId: "primary" | "s1" | "s2" | "s3") => ({
  userId: USER_ID, key: KEY, serverId,
  serverDomain: serverId === "primary" ? "api.sociocyber.site" : `api-${serverId}.sociocyber.site`,
});
const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => url);

function route() {
  const post = vi.fn();
  registerClientProvisioningRoutes({ post } as unknown as Express);
  expect(post.mock.calls[0][0]).toBe("/api/vpn/client-key");
  return post.mock.calls[0][1] as (req: Request, res: ExpressResponse) => Promise<void>;
}

function request(body: unknown = { action: "create", userId: USER_ID }, ip = "192.0.2.1") {
  const headers = new Map<string, string>();
  const result = { status: 200, body: undefined as unknown, headers };
  const res = {
    setHeader: vi.fn((name: string, value: string) => { headers.set(name, value); }),
    status: vi.fn((status: number) => { result.status = status; return res; }),
    json: vi.fn((body: unknown) => { result.body = body; return res; }),
  };
  return { req: { body, ip } as Request, res: res as unknown as ExpressResponse, result };
}

function provider(body: unknown = { hysteria2_url: KEY }, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

async function invoke(body?: unknown, ip?: string) {
  const { req, res, result } = request(body, ip);
  await route()(req, res);
  return result;
}

beforeEach(() => {
  __testing.resetState();
  vi.stubEnv("CYBERVPN_CLIENT_API_KEY", API_KEY);
  // Future-provider scenarios are mock-only and opt into all three explicitly.
  vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "s1,s2,s3");
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected provider HTTP request"))));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("client provisioning response parsing", () => {
  it("finds a hy2 key nested in server JSON", () => {
    expect(__testing.findHysteriaUri({ data: { client: { uri: "hy2://secret@example.test:443?auth=x" } } }))
      .toBe("hy2://secret@example.test:443?auth=x");
  });
  it("finds the actual provider hysteria2_url response field", () => {
    expect(__testing.findHysteriaUri({ status: "success", hysteria2_url: KEY })).toBe(KEY);
  });
  it("finds a hysteria2 URI embedded in plain text", () => {
    expect(__testing.findHysteriaUri("Created: hysteria2://user@example.test:8443?auth=abc"))
      .toBe("hysteria2://user@example.test:8443?auth=abc");
  });
  it("handles arrays, rejects an invalid first candidate, and lowercases the scheme", () => {
    expect(__testing.findHysteriaUri(["hy2://bad:0", { result: "HY2://secret@example.test:443" }]))
      .toBe("hy2://secret@example.test:443");
  });
  it("retains an exact key fragment ending in punctuation", () => {
    expect(__testing.findHysteriaUri(`${KEY}.`)).toBe(`${KEY}.`);
  });
  it.each([
    { ok: true, message: "client created" }, "hysteria://secret@example.test:443", "hy2://", "hy2://secret@:443",
    "hy2://example.test:443", "hy2://secret@example.test:0", "hy2://secret@example.test:65536",
    "hy2://secret@example.test:notaport", "hy2://secret@example.test:443/config", "hy2://secret@example.test:443?auth=%zz",
  ])("rejects an invalid or unsupported key: %j", (input) => {
    expect(__testing.findHysteriaUri(input)).toBeUndefined();
  });
  it("bounds recursive depth and key length", () => {
    let nested: unknown = KEY;
    for (let i = 0; i < 10; i++) nested = { data: nested };
    expect(__testing.findHysteriaUri(nested)).toBeUndefined();
    expect(__testing.findHysteriaUri(`hy2://${"x".repeat(17_000)}@example.test:443`)).toBeUndefined();
  });
});

describe("client provisioning backend route", () => {
  it("preserves create email/days=0 contract and server-only API key", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    const result = await invoke();
    expect(result.status).toBe(200);
    expect(result.body).toEqual(resultFor("s1"));
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(`${PRIMARY}/api/create-client`);
    expect(JSON.parse(init!.body as string)).toEqual({ email: USER_ID, days: 0 });
    expect(init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": API_KEY }, redirect: "error" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(result.body)).not.toContain(API_KEY);
  });

  it.each(["s1", "s2", "s3"] as const)("recreates only on known issuer %s with email-only body", async (serverId) => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    const result = await invoke({ action: "recreate", userId: USER_ID, serverId });
    expect(result.body).toEqual(resultFor(serverId));
    expect(urls()).toEqual([`https://api-${serverId}.sociocyber.site/api/recreate-client`]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ email: USER_ID });
  });

  it("uses CREATE in s1 -> s2 -> s3 order for unknown legacy issuer", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("offline", 503)).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID })).body).toEqual(resultFor("s3"));
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`, `${RESERVE}/api/create-client`, `${THIRD}/api/create-client`]);
    for (const [, init] of vi.mocked(fetch).mock.calls) expect(JSON.parse(init!.body as string)).toEqual({ email: USER_ID, days: 0 });
  });

  it("initial CREATE always starts on s1 even when serverId s3 is supplied", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "create", userId: USER_ID, serverId: "s3" })).body).toEqual(resultFor("s1"));
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`]);
  });

  it("recovers create conflict on the same provider before failover", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider({ error: "Client already exists" }, 409)).mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s1"));
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`, `${PRIMARY}/api/recreate-client`]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string)).toEqual({ email: USER_ID });
  });

  it("falls back after failed conflict recovery and recovers a reserve conflict once", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("exists", 409)).mockResolvedValueOnce(provider("unavailable", 503))
      .mockResolvedValueOnce(provider("exists", 409)).mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s2"));
    expect(urls()).toEqual([
      `${PRIMARY}/api/create-client`, `${PRIMARY}/api/recreate-client`, `${RESERVE}/api/create-client`, `${RESERVE}/api/recreate-client`,
    ]);
  });

  it("bounds same-server 409 recovery to one recreate and reaches s3", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("exists", 409)).mockResolvedValueOnce(provider("exists", 409))
      .mockResolvedValueOnce(provider("exists", 409)).mockResolvedValueOnce(provider("exists", 409))
      .mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s3"));
    expect(urls()).toEqual([
      `${PRIMARY}/api/create-client`, `${PRIMARY}/api/recreate-client`, `${RESERVE}/api/create-client`,
      `${RESERVE}/api/recreate-client`, `${THIRD}/api/create-client`,
    ]);
  });

  it.each(["network", "invalid", "http"])("falls back after primary %s failure", async (kind) => {
    if (kind === "network") vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    else vi.mocked(fetch).mockResolvedValueOnce(kind === "invalid" ? provider({ key: "hy2://bad" }) : provider("unavailable", 503));
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s2"));
    expect(urls()[1]).toBe(`${RESERVE}/api/create-client`);
  });

  it.each([
    ["s1", PRIMARY, RESERVE, THIRD], ["s2", RESERVE, PRIMARY, THIRD], ["s3", THIRD, PRIMARY, RESERVE],
  ])("unavailable issuer %s uses CREATE on other providers, never blind recreate", async (serverId, issuer, next, last) => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("error", 502)).mockResolvedValueOnce(provider("error", 503))
      .mockResolvedValueOnce(provider());
    const result = await invoke({ action: "recreate", userId: USER_ID, serverId });
    expect(result.status).toBe(200);
    expect(urls()).toEqual([`${issuer}/api/recreate-client`, `${next}/api/create-client`, `${last}/api/create-client`]);
    expect(result.body).toEqual(resultFor(serverId === "s3" ? "s2" : "s3"));
  });

  it("a missing issuer account fails over by CREATE, not another RECREATE", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("not found", 404)).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "s2" })).body).toEqual(resultFor("s1"));
    expect(urls()).toEqual([`${RESERVE}/api/recreate-client`, `${PRIMARY}/api/create-client`]);
  });

  it("a failover CREATE conflict permits recovery only on that same server", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("offline", 503)).mockResolvedValueOnce(provider("exists", 409))
      .mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "s1" })).body).toEqual(resultFor("s2"));
    expect(urls()).toEqual([`${PRIMARY}/api/recreate-client`, `${RESERVE}/api/create-client`, `${RESERVE}/api/recreate-client`]);
  });

  it("fails closed without server credentials and does not consume rate limits", async () => {
    vi.stubEnv("CYBERVPN_CLIENT_API_KEY", " ");
    for (let i = 0; i < 5; i++) expect((await invoke()).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("CYBERVPN_CLIENT_API_KEY", API_KEY);
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke()).status).toBe(200);
  });

  it.each([
    undefined, null, {}, { action: "delete", userId: USER_ID }, { action: "create", userId: "short" },
    { action: "create", userId: "invalid@user.test" }, { action: "create", userId: 123 },
    ...["unknown", "sociocyber", "sakuracraft", "https://evil.example.test", "__proto__", null, 1, {}, []]
      .map((serverId) => ({ action: "recreate", userId: USER_ID, serverId })),
  ])("rejects malformed requests without provider HTTP: %j", async (body) => {
    const { req, res, result } = request(body);
    req.body = body;
    await route()(req, res);
    expect(result.status).toBe(400);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores arbitrary URL fields and keeps provider requests on the allowlist", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "create", userId: USER_ID, serverDomain: "evil.example.test", url: "https://evil.example.test" })).status).toBe(200);
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`]);
  });

  it("coalesces simultaneous same-action requests for one installation", async () => {
    let resolve!: (response: globalThis.Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<globalThis.Response>((done) => { resolve = done; }));
    const handler = route();
    const a = request(); const b = request();
    const first = handler(a.req, a.res); const second = handler(b.req, b.res);
    expect(fetch).toHaveBeenCalledTimes(1);
    resolve(provider());
    await Promise.all([first, second]);
    expect(a.result.body).toEqual(b.result.body);
    expect(a.result.status).toBe(200);
  });

  it("coalesces same issuer recreate requests", async () => {
    let resolve!: (response: globalThis.Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const handler = route();
    const a = request({ action: "recreate", userId: USER_ID, serverId: "s3" });
    const b = request({ action: "recreate", userId: USER_ID, serverId: "s3" });
    const first = handler(a.req, a.res); const second = handler(b.req, b.res);
    expect(fetch).toHaveBeenCalledTimes(1);
    resolve(provider());
    await Promise.all([first, second]);
    expect(a.result.body).toEqual(resultFor("s3"));
    expect(a.result.body).toEqual(b.result.body);
  });

  it.each([undefined, "s2"])("rejects overlapping recreate with different issuer %s", async (serverId) => {
    let resolve!: (response: globalThis.Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const handler = route();
    const a = request({ action: "recreate", userId: USER_ID, serverId: "s1" });
    const b = request({ action: "recreate", userId: USER_ID, ...(serverId ? { serverId } : {}) });
    const first = handler(a.req, a.res);
    await handler(b.req, b.res);
    expect(b.result.status).toBe(409);
    expect(b.result.headers.get("Retry-After")).toBe("24");
    expect(fetch).toHaveBeenCalledTimes(1);
    resolve(provider());
    await first;
  });

  it("rejects an overlapping opposite action without rotating twice", async () => {
    let resolve!: (response: globalThis.Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const handler = route();
    const a = request(); const b = request({ action: "recreate", userId: USER_ID, serverId: "s1" });
    const first = handler(a.req, a.res);
    await handler(b.req, b.res);
    expect(b.result.status).toBe(409);
    expect(b.result.headers.get("Retry-After")).toBe("24");
    expect(fetch).toHaveBeenCalledTimes(1);
    resolve(provider());
    await first;
  });

  it("uses a short per-action cooldown but allows a manual recreate after create", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(async () => provider());
    expect((await invoke()).status).toBe(200);
    const throttled = await invoke();
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("5");
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "s1" })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await invoke()).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("bounds all three stalled fetches to 8 seconds each and 24 total even if abort is ignored", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(() => new Promise(() => undefined));
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[0][1]!.signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(fetch).mock.calls[1][1]!.signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).status).toBe(502);
    expect(vi.mocked(fetch).mock.calls[2][1]!.signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds stalled response body reads and still falls back", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, headers: new Headers(), text: () => new Promise(() => undefined) } as globalThis.Response)
      .mockResolvedValueOnce(provider());
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).body).toEqual(resultFor("s2"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares each 8-second budget between CREATE and 409 recovery", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(provider("exists", 409)), 6_000)))
      .mockImplementation(() => new Promise(() => undefined));
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).status).toBe(502);
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`, `${PRIMARY}/api/recreate-client`, `${RESERVE}/api/create-client`, `${THIRD}/api/create-client`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not perform recovery when a slow conflict already exhausted the provider budget", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(provider("exists", 409)), 8_000)))
      .mockResolvedValueOnce(provider());
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).body).toEqual(resultFor("s2"));
    expect(urls()).toEqual([`${PRIMARY}/api/create-client`, `${RESERVE}/api/create-client`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborted late issuer response never rotates a second account after successful failover", async () => {
    vi.useFakeTimers();
    let finish!: (response: globalThis.Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(provider());
    const pending = invoke({ action: "recreate", userId: USER_ID, serverId: "s1" });
    await vi.advanceTimersByTimeAsync(8_000);
    const result = await pending;
    expect(result.body).toEqual(resultFor("s2"));
    finish(provider());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.body).toEqual(resultFor("s2"));
  });

  it("rejects oversized provider responses and uses reserve", async () => {
    const tooLarge = new globalThis.Response(KEY, { headers: { "Content-Length": "999999" } });
    vi.mocked(fetch).mockResolvedValueOnce(tooLarge).mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s2"));
  });

  it("does not leak provider credentials, raw bodies or arbitrary exception details", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error(`${API_KEY} ${KEY} ${USER_ID}`))
      .mockResolvedValueOnce(provider(`${API_KEY} ${KEY}`, 500)).mockResolvedValueOnce(provider(`${API_KEY} ${USER_ID}`, 502));
    const result = await invoke();
    expect(result.status).toBe(502);
    const text = JSON.stringify(result.body) + JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(USER_ID);
  });
});

describe("active provisioning provider configuration", () => {
  beforeEach(() => {
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", undefined);
  });

  it.each([undefined, "", "   "])("defaults to only deployed primary for configuration %j", async (config) => {
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", config);
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    const result = await invoke();
    expect(result.status).toBe(200);
    expect(result.body).toEqual(resultFor("primary"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ email: USER_ID, days: 0 });
  });

  it("does not contact undeployed future providers after a default-primary failure", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("offline", 503));
    expect((await invoke()).status).toBe(502);
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`]);
  });

  it("recreates an enabled primary issuer on the same database with email only", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "primary" })).body).toEqual(resultFor("primary"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/recreate-client`]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ email: USER_ID });
  });

  it.each([undefined, "s1", "s2", "s3"])("missing or inactive issuer %s creates on current primary", async (serverId) => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    const result = await invoke({ action: "recreate", userId: USER_ID, ...(serverId ? { serverId } : {}) });
    expect(result.body).toEqual(resultFor("primary"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ email: USER_ID, days: 0 });
  });

  it("CREATE ignores an inactive supplied issuer and never remaps its ID", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "create", userId: USER_ID, serverId: "s3" })).body).toEqual(resultFor("primary"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`]);
  });

  it("recovers a primary CREATE conflict only on that same database", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(provider("exists", 409)).mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("primary"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`, `${DEPLOYED_PRIMARY}/api/recreate-client`]);
  });

  it.each(["unknown", "primary,unknown", "unknown,primary", "https://evil.example.test", "primary,https://evil.example.test",
    "api.sociocyber.site", "sakuracraft", "PRIMARY", "__proto__", ",", "primary,", ",primary", "primary,,s1"])(
    "fails closed with safe 503 for nonempty invalid configuration %s", async (config) => {
      vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", config);
      for (let i = 0; i < 5; i++) {
        const result = await invoke();
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ error: "Client provisioning is not configured" });
        expect(result.headers.get("Cache-Control")).toBe("no-store");
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
      // Invalid configuration does not consume rate limits or start a cooldown.
      vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "primary");
      vi.mocked(fetch).mockResolvedValueOnce(provider());
      expect((await invoke()).status).toBe(200);
    },
  );

  it("preserves configured order, trims IDs, and attempts duplicate IDs only once", async () => {
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", " s3, primary, s3, s1 ");
    vi.mocked(fetch).mockResolvedValueOnce(provider("offline", 503)).mockResolvedValueOnce(provider("offline", 503))
      .mockResolvedValueOnce(provider());
    expect((await invoke()).body).toEqual(resultFor("s1"));
    expect(urls()).toEqual([`${THIRD}/api/create-client`, `${DEPLOYED_PRIMARY}/api/create-client`, `${PRIMARY}/api/create-client`]);
  });

  it("tries enabled issuer first then CREATE fallbacks in configured order", async () => {
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "s3,primary,s2,s1");
    vi.mocked(fetch).mockResolvedValueOnce(provider("offline", 503)).mockResolvedValueOnce(provider("offline", 503))
      .mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "primary" })).body).toEqual(resultFor("s2"));
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/recreate-client`, `${THIRD}/api/create-client`, `${RESERVE}/api/create-client`]);
  });

  it("does not recreate primary when an explicit future-provider configuration disables it", async () => {
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "s2,s1");
    vi.mocked(fetch).mockResolvedValueOnce(provider());
    expect((await invoke({ action: "recreate", userId: USER_ID, serverId: "primary" })).body).toEqual(resultFor("s2"));
    expect(urls()).toEqual([`${RESERVE}/api/create-client`]);
  });

  it("bounds a stalled default-primary request to eight seconds with no future-provider fallback", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(() => new Promise(() => undefined));
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).status).toBe(502);
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`]);
    expect(vi.mocked(fetch).mock.calls[0][1]!.signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the 24-second total bound even when all four providers are explicitly enabled", async () => {
    vi.useFakeTimers();
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "primary,s1,s2,s3");
    vi.mocked(fetch).mockImplementation(() => new Promise(() => undefined));
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(24_000);
    expect((await pending).status).toBe(502);
    expect(urls()).toEqual([`${DEPLOYED_PRIMARY}/api/create-client`, `${PRIMARY}/api/create-client`, `${RESERVE}/api/create-client`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps the last provider to the remaining total budget, not a fresh eight seconds", async () => {
    vi.useFakeTimers();
    vi.stubEnv("CYBERVPN_PROVISIONING_SERVERS", "primary,s1,s2,s3");
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(provider("offline", 503)), 4_000)))
      .mockImplementation(() => new Promise(() => undefined));
    const pending = invoke();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(4_000);
    expect((await pending).status).toBe(502);
    expect(vi.mocked(fetch).mock.calls[3][1]!.signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("rate windows", () => {
  it("expires old attempts without an indefinite block", () => {
    const attempts = new Map<string, number[]>();
    expect(__testing.allowed(attempts, USER_ID, 2, 0)).toBe(true);
    expect(__testing.allowed(attempts, USER_ID, 2, 1)).toBe(true);
    expect(__testing.allowed(attempts, USER_ID, 2, 2)).toBe(false);
    expect(__testing.allowed(attempts, USER_ID, 2, 60_001)).toBe(true);
  });
});
