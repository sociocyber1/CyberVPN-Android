import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getItem: vi.fn(),
  setItem: vi.fn(),
  randomUUID: vi.fn(),
  apiBase: vi.fn(),
  platform: { OS: "android" },
}));
vi.mock("expo-crypto", () => ({ randomUUID: mocks.randomUUID }));
vi.mock("expo-secure-store", () => ({ getItemAsync: mocks.getItem, setItemAsync: mocks.setItem }));
vi.mock("react-native", () => ({ Platform: mocks.platform }));
vi.mock("@/constants/oauth", () => ({ getApiBaseUrl: mocks.apiBase }));
// This suite owns persistence/provisioning logic; transport has a separate suite.
vi.mock("../lib/provisioning-transport", () => ({ postClientKey: (base: string, body: string, signal: AbortSignal) => fetch(`${base.replace(/\/+$/u, "")}/api/vpn/client-key`, { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", signal }) }));

const USER_ID = "a05465a9-b634-4fa3-a76c-6f38d03dca32";
const KEY = "hysteria2://fixture-only@example.test:443/?sni=example.test#Personal";
const IMPORTED = "hy2://custom@example.test:8443#Custom";
const USER_ID_KEY = "cybervpn_user_id_v1";
const CLIENT_KEY = "cybervpn_client_key_v1";
let storage: Map<string, string>;
let client: typeof import("../lib/client-provisioning");

function response(body: unknown = { userId: USER_ID, key: KEY, serverId: "primary" }, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  storage = new Map();
  mocks.getItem.mockImplementation(async (key: string) => storage.get(key) ?? null);
  mocks.setItem.mockImplementation(async (key: string, value: string) => { storage.set(key, value); });
  mocks.randomUUID.mockReturnValue(USER_ID);
  mocks.apiBase.mockReturnValue("https://backend.example.test");
  mocks.platform.OS = "android";
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected HTTP request"))));
  client = await import("../lib/client-provisioning");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("installation identity", () => {
  it("generates and persists one UUID for concurrent calls", async () => {
    const ids = await Promise.all([client.getClientUserId(), client.getClientUserId(), client.getClientUserId()]);
    expect(ids).toEqual([USER_ID, USER_ID, USER_ID]);
    expect(mocks.randomUUID).toHaveBeenCalledTimes(1);
    expect(mocks.setItem).toHaveBeenCalledTimes(1);
    expect(storage.get(USER_ID_KEY)).toBe(USER_ID);
    expect(await client.getClientUserId()).toBe(USER_ID);
    expect(mocks.randomUUID).toHaveBeenCalledTimes(1);
  });

  it("preserves a compatible stored legacy ID and replaces invalid storage", async () => {
    storage.set(USER_ID_KEY, "legacy_user-123");
    expect(await client.getClientUserId()).toBe("legacy_user-123");
    expect(mocks.randomUUID).not.toHaveBeenCalled();
    storage.set(USER_ID_KEY, "bad@id");
    expect(await client.getClientUserId()).toBe(USER_ID);
  });

  it("does not retain a rejected identity promise", async () => {
    mocks.getItem.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(client.getClientUserId()).rejects.toThrow("storage unavailable");
    expect(await client.getClientUserId()).toBe(USER_ID);
  });

  it("does not send provider requests when identity persistence fails", async () => {
    mocks.setItem.mockRejectedValueOnce(new Error("secure storage failed"));
    await expect(client.provisionClient("create")).rejects.toThrow("secure storage failed");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("key validation and origins", () => {
  it("imports a key by default and persists key plus origin in one secure item", async () => {
    expect(await client.storeClientKey(IMPORTED)).toBe(IMPORTED);
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: IMPORTED, origin: "imported" });
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    expect(mocks.setItem).toHaveBeenCalledTimes(1);
  });

  it("persists provisioned origin and switches to imported on manual replacement", async () => {
    await client.storeClientKey(KEY, "provisioned");
    expect(await client.readStoredClientKeyOrigin()).toBe("provisioned");
    await client.storeClientKey(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
  });

  it("treats valid legacy raw keys and unknown metadata as imported", async () => {
    storage.set(CLIENT_KEY, KEY);
    expect(await client.readStoredClientKey()).toBe(KEY);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    storage.set(CLIENT_KEY, JSON.stringify({ key: KEY, origin: "unknown" }));
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
  });

  it("treats missing and invalid keys as absent with imported origin", async () => {
    expect(await client.readStoredClientKey()).toBeNull();
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    for (const stored of ["invalid", "hy2://bad", JSON.stringify({ key: "hy2://bad", origin: "provisioned" }), "[]", "null"]) {
      storage.set(CLIENT_KEY, stored);
      expect(await client.readStoredClientKey()).toBeNull();
      expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    }
  });

  it("supports IPv6, default port, encoded authentication and lowercase native schemes", () => {
    expect(client.normalizeClientKey("HY2://user%3Asecret@[2001:db8::1]:443/?sni=example.test")).toBe("hy2://user%3Asecret@[2001:db8::1]:443/?sni=example.test");
    expect(client.normalizeClientKey("hysteria2://secret@example.test")).toBe("hysteria2://secret@example.test");
    expect(client.normalizeClientKey(`Created: (${IMPORTED}).`)).toBe(IMPORTED);
    expect(client.normalizeClientKey(`${IMPORTED}.`)).toBe(`${IMPORTED}.`);
  });

  it.each([
    "hysteria://secret@example.test:443", "hy2://", "hy2://example.test:443", "hy2://secret@:443",
    "hy2://secret@example.test:0", "hy2://secret@example.test:65536", "hy2://secret@example.test:no",
    "hy2://secret@example.test:443/config", "hy2://secret@example.test:443?auth=%zz",
  ])("rejects malformed key %s without changing existing storage", async (key) => {
    await client.storeClientKey(IMPORTED);
    expect(client.normalizeClientKey(key)).toBeNull();
    await expect(client.storeClientKey(key)).rejects.toThrow("Некорректный ключ");
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
  });

  it("bounds key input length", () => {
    expect(client.normalizeClientKey(`hy2://${"x".repeat(17_000)}@example.test:443`)).toBeNull();
  });

  it("recovers the key write queue after failed persistence", async () => {
    mocks.setItem.mockRejectedValueOnce(new Error("write failed"));
    await expect(client.storeClientKey(KEY)).rejects.toThrow("write failed");
    expect(await client.storeClientKey(IMPORTED)).toBe(IMPORTED);
  });
});

describe("client provisioning requests", () => {
  it("requests initial create, sends no provider API key, and stores provisioned origin", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response());
    expect(await client.provisionClient("create")).toEqual({ userId: USER_ID, key: KEY, serverId: "primary" });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("https://backend.example.test/api/vpn/client-key");
    expect(JSON.parse(init!.body as string)).toEqual({ action: "create", userId: USER_ID });
    expect(init!.headers).toEqual({ "Content-Type": "application/json" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(await client.readStoredClientKeyOrigin()).toBe("provisioned");
    expect(await client.readStoredClientRecord()).toEqual({ key: KEY, origin: "provisioned", serverId: "primary" });
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: KEY, origin: "provisioned", serverId: "primary" });
  });

  it("allows manual recreate directly after initial create using the same ID", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response()).mockResolvedValueOnce(response({ userId: USER_ID, key: IMPORTED, serverId: "s2" }));
    await client.provisionClient("create");
    expect(await client.provisionClient("recreate")).toEqual({ userId: USER_ID, key: IMPORTED, serverId: "s2" });
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId: "primary" });
    expect(mocks.randomUUID).toHaveBeenCalledTimes(1);
    expect(await client.readStoredClientKeyOrigin()).toBe("provisioned");
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "provisioned", serverId: "s2" });
  });

  it("coalesces concurrent same-action calls and rejects opposite actions", async () => {
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const a = client.provisionClient("create"); const b = client.provisionClient("create");
    expect(a).toBe(b);
    await expect(client.provisionClient("recreate")).rejects.toThrow("Другой запрос");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    resolve(response());
    expect(await a).toEqual(await b);
  });

  it("reports missing native build configuration without HTTP", async () => {
    mocks.apiBase.mockReturnValue("");
    await expect(client.provisionClient("create")).rejects.toThrow("EXPO_PUBLIC_API_BASE_URL");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["not-a-url", "file:///tmp", "https://user:password@example.test", "https://example.test?secret=x"])("rejects malformed API base %s", async (base) => {
    mocks.apiBase.mockReturnValue(base);
    await expect(client.provisionClient("create")).rejects.toThrow("Некорректный адрес API");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("supports web same-origin provisioning when no explicit base is set", async () => {
    mocks.platform.OS = "web";
    mocks.apiBase.mockReturnValue("");
    vi.mocked(fetch).mockResolvedValueOnce(response());
    await client.provisionClient("create");
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe("/api/vpn/client-key");
  });

  it.each([
    { userId: USER_ID, key: "hy2://bad" }, { userId: USER_ID, key: 123 }, { userId: USER_ID },
    { userId: "another-user", key: KEY, serverId: "s1" }, null, [],
    ...[undefined, null, "unknown", "sociocyber", "sakuracraft", "https://evil.example.test", "__proto__", 123, {}]
      .map((serverId) => ({ userId: USER_ID, key: KEY, serverId })),
    { userId: USER_ID, key: KEY, serverId: "s1", serverDomain: "evil.example.test" },
    { userId: USER_ID, key: KEY, serverId: "primary", serverDomain: "api-s1.sociocyber.site" },
    { userId: USER_ID, key: KEY, serverId: "s1", serverDomain: "api.sociocyber.site" },
  ])("rejects an invalid success payload and preserves the imported key: %j", async (payload) => {
    await client.storeClientKey(IMPORTED);
    vi.mocked(fetch).mockResolvedValueOnce(response(payload));
    await expect(client.provisionClient("recreate")).rejects.toThrow();
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
  });

  it("handles HTML/invalid JSON from a missing published route", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("Cannot POST /api/vpn/client-key", { status: 404 }));
    await expect(client.provisionClient("create")).rejects.toThrow("HTTP 404");
  });

  it("reports missing backend credentials separately from network errors", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ error: "Client provisioning is not configured" }, 503));
    await expect(client.provisionClient("create")).rejects.toThrow("Сервер выдачи ключей не настроен");
  });

  it("translates network failure to an actionable error", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Network request failed"));
    await expect(client.provisionClient("create")).rejects.toThrow("Проверьте интернет");
  });

  it("applies cooldown after success and permits a later retry", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(async () => response());
    await client.provisionClient("create");
    await expect(client.provisionClient("create")).rejects.toThrow("5 сек.");
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await client.provisionClient("create");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("honors server Retry-After without an indefinite cooldown", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce(response({ error: "Too many requests" }, 429, { "Retry-After": "20" })).mockResolvedValueOnce(response());
    await expect(client.provisionClient("create")).rejects.toThrow("недавно");
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(client.provisionClient("create")).rejects.toThrow("15 сек.");
    await vi.advanceTimersByTimeAsync(15_000);
    await client.provisionClient("create");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("times out stalled fetch, clears in-flight state and prevents late key writes", async () => {
    vi.useFakeTimers();
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const pending = client.provisionClient("create");
    const rejection = expect(pending).rejects.toThrow("35 секунд");
    await vi.advanceTimersByTimeAsync(35_000);
    await rejection;
    expect(vi.mocked(fetch).mock.calls[0][1]!.signal!.aborted).toBe(true);
    await client.storeClientKey(IMPORTED);
    resolve(response());
    await vi.advanceTimersByTimeAsync(0);
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
    await expect(client.provisionClient("create")).rejects.toThrow("5 сек.");
    await vi.advanceTimersByTimeAsync(5_000);
    vi.mocked(fetch).mockResolvedValueOnce(response());
    await client.provisionClient("create");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a stalled response body read", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: () => new Promise(() => undefined) } as Response);
    const pending = client.provisionClient("create");
    const rejection = expect(pending).rejects.toThrow("35 секунд");
    await vi.advanceTimersByTimeAsync(35_000);
    await rejection;
    expect(await client.readStoredClientKey()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not overwrite a manual import made while provisioning is in flight", async () => {
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const pending = client.provisionClient("create");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await client.storeClientKey(IMPORTED);
    resolve(response());
    await expect(pending).rejects.toThrow("Ключ был импортирован");
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
  });

  it("manual import wins even when a provisioning secure-store write has already begun", async () => {
    storage.set(USER_ID_KEY, USER_ID);
    let finishProvisionWrite!: () => void;
    mocks.setItem.mockImplementationOnce((key: string, value: string) => new Promise<void>((resolve) => {
      finishProvisionWrite = () => { storage.set(key, value); resolve(); };
    }));
    vi.mocked(fetch).mockResolvedValueOnce(response());
    const pending = client.provisionClient("create");
    await vi.waitFor(() => expect(mocks.setItem).toHaveBeenCalledTimes(1));
    const imported = client.storeClientKey(IMPORTED);
    finishProvisionWrite();
    await expect(pending).rejects.toThrow("Ключ был импортирован");
    await imported;
    expect(await client.readStoredClientKey()).toBe(IMPORTED);
    expect(await client.readStoredClientKeyOrigin()).toBe("imported");
  });
});

describe("issuer-aware client records", () => {
  it.each(["primary", "s1", "s2", "s3"] as const)("atomically persists and restores issuer %s", async (serverId) => {
    await client.storeClientKey(KEY, "provisioned", serverId);
    expect(mocks.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: KEY, origin: "provisioned", serverId });
    expect(await client.readStoredClientRecord()).toEqual({ key: KEY, origin: "provisioned", serverId });
  });

  it("manual import removes any prior issuer and does not auto-request a key", async () => {
    await client.storeClientKey(KEY, "provisioned", "s3");
    await client.storeClientKey(IMPORTED);
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "imported" });
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: IMPORTED, origin: "imported" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("imported metadata never establishes an issuer, even if a serverId is provided", async () => {
    await client.storeClientKey(IMPORTED, "imported", "s1");
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "imported" });
    storage.set(CLIENT_KEY, JSON.stringify({ key: IMPORTED, origin: "imported", serverId: "s2" }));
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "imported" });
  });

  it.each([undefined, "sociocyber", "sakuracraft", "unknown", "https://evil.example.test", "__proto__", null])(
    "discards unknown legacy issuer %s instead of guessing from URI", async (serverId) => {
      storage.set(CLIENT_KEY, JSON.stringify({ key: KEY, origin: "provisioned", serverId }));
      expect(await client.readStoredClientRecord()).toEqual({ key: KEY, origin: "provisioned" });
      vi.mocked(fetch).mockResolvedValueOnce(response());
      await client.provisionClient("recreate");
      expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "create", userId: USER_ID });
    },
  );

  it.each([null, KEY, JSON.stringify({ key: IMPORTED, origin: "imported" })])(
    "manual recreate with absent/imported issuer uses CREATE for a personal key", async (stored) => {
      if (stored) storage.set(CLIENT_KEY, stored);
      vi.mocked(fetch).mockResolvedValueOnce(response());
      await client.provisionClient("recreate");
      expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "create", userId: USER_ID });
      expect(await client.readStoredClientRecord()).toEqual({ key: KEY, origin: "provisioned", serverId: "primary" });
    },
  );

  it.each(["primary", "s1", "s2", "s3"] as const)("manual recreate forwards only saved issuer %s", async (serverId) => {
    await client.storeClientKey(KEY, "provisioned", serverId);
    vi.mocked(fetch).mockResolvedValueOnce(response({ userId: USER_ID, key: KEY, serverId }));
    await client.provisionClient("recreate");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId });
  });

  it("CREATE does not forward issuer from an existing record", async () => {
    await client.storeClientKey(KEY, "provisioned", "s3");
    vi.mocked(fetch).mockResolvedValueOnce(response());
    await client.provisionClient("create");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "create", userId: USER_ID });
  });

  it("next recreation uses the new issuer after backend failover", async () => {
    vi.useFakeTimers();
    await client.storeClientKey(KEY, "provisioned", "s1");
    vi.mocked(fetch).mockResolvedValueOnce(response({ userId: USER_ID, key: IMPORTED, serverId: "s3", serverDomain: "api-s3.sociocyber.site" }))
      .mockResolvedValueOnce(response({ userId: USER_ID, key: KEY, serverId: "s3" }));
    expect(await client.provisionClient("recreate")).toEqual({ userId: USER_ID, key: IMPORTED, serverId: "s3", serverDomain: "api-s3.sociocyber.site" });
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "provisioned", serverId: "s3" });
    await vi.advanceTimersByTimeAsync(5_000);
    await client.provisionClient("recreate");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId: "s3" });
  });

  it.each([
    ["primary", "api.sociocyber.site"], ["s1", "api-s1.sociocyber.site"],
    ["s2", "api-s2.sociocyber.site"], ["s3", "api-s3.sociocyber.site"],
  ] as const)("accepts only the registry domain for issuer %s", async (serverId, serverDomain) => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ userId: USER_ID, key: KEY, serverId, serverDomain }));
    expect(await client.provisionClient("create")).toEqual({ userId: USER_ID, key: KEY, serverId, serverDomain });
    expect(await client.readStoredClientRecord()).toEqual({ key: KEY, origin: "provisioned", serverId });
  });

  it("recreates the same primary issuer after initial CREATE", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      userId: USER_ID, key: IMPORTED, serverId: "primary", serverDomain: "api.sociocyber.site",
    }));
    await client.provisionClient("create");
    expect(await client.provisionClient("recreate")).toEqual({
      userId: USER_ID, key: IMPORTED, serverId: "primary", serverDomain: "api.sociocyber.site",
    });
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId: "primary" });
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "provisioned", serverId: "primary" });
  });

  it.each(["s1", "s2", "s3"] as const)("replaces inactive issuer %s atomically with primary returned by backend", async (serverId) => {
    vi.useFakeTimers();
    await client.storeClientKey(KEY, "provisioned", serverId);
    vi.mocked(fetch).mockResolvedValueOnce(response({ userId: USER_ID, key: IMPORTED, serverId: "primary", serverDomain: "api.sociocyber.site" }))
      .mockResolvedValueOnce(response());
    await client.provisionClient("recreate");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId });
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: IMPORTED, origin: "provisioned", serverId: "primary" });
    await vi.advanceTimersByTimeAsync(5_000);
    await client.provisionClient("recreate");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string)).toEqual({ action: "recreate", userId: USER_ID, serverId: "primary" });
  });

  it("never surfaces backend error bodies containing credentials or URIs", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ error: `sensitive-provider-key ${KEY} ${USER_ID}` }, 502));
    const error = await client.provisionClient("create").catch((value) => value as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("HTTP 502");
    expect((error as Error).message).not.toContain("sensitive-provider-key");
    expect((error as Error).message).not.toContain(KEY);
    expect((error as Error).message).not.toContain(USER_ID);
  });

  it("never surfaces arbitrary fetch exception text", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error(`sensitive-provider-key ${KEY} ${USER_ID}`));
    const error = await client.provisionClient("create").catch((value) => value as Error);
    expect((error as Error).message).toContain("Проверьте интернет");
    expect((error as Error).message).not.toContain("sensitive-provider-key");
    expect((error as Error).message).not.toContain(KEY);
    expect((error as Error).message).not.toContain(USER_ID);
  });

  it("rejected issuer response leaves key/origin/issuer unchanged atomically", async () => {
    await client.storeClientKey(IMPORTED, "provisioned", "s2");
    vi.mocked(fetch).mockResolvedValueOnce(response({ userId: USER_ID, key: KEY, serverId: "unknown" }));
    await expect(client.provisionClient("recreate")).rejects.toThrow("неизвестный источник");
    expect(await client.readStoredClientRecord()).toEqual({ key: IMPORTED, origin: "provisioned", serverId: "s2" });
  });

  it("import during issuer read prevents a stale recreate from being sent", async () => {
    storage.set(USER_ID_KEY, USER_ID);
    storage.set(CLIENT_KEY, JSON.stringify({ key: KEY, origin: "provisioned", serverId: "s2" }));
    let finishRead!: (value: string) => void;
    mocks.getItem.mockImplementation(async (key: string) => {
      if (key === CLIENT_KEY) return new Promise<string>((resolve) => { finishRead = resolve; });
      return storage.get(key) ?? null;
    });
    const pending = client.provisionClient("recreate");
    await vi.waitFor(() => expect(finishRead).toBeTypeOf("function"));
    await client.storeClientKey(IMPORTED);
    finishRead(JSON.stringify({ key: KEY, origin: "provisioned", serverId: "s2" }));
    await expect(pending).rejects.toThrow("Ключ был импортирован");
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(storage.get(CLIENT_KEY)!)).toEqual({ key: IMPORTED, origin: "imported" });
  });

  it("35-second whole request budget includes stalled issuer reads and blocks late HTTP", async () => {
    vi.useFakeTimers();
    storage.set(USER_ID_KEY, USER_ID);
    let finishRead!: (value: string) => void;
    mocks.getItem.mockImplementation(async (key: string) => {
      if (key === CLIENT_KEY) return new Promise<string>((resolve) => { finishRead = resolve; });
      return storage.get(key) ?? null;
    });
    const pending = client.provisionClient("recreate");
    const rejection = expect(pending).rejects.toThrow("35 секунд");
    await vi.advanceTimersByTimeAsync(35_000);
    await rejection;
    finishRead(JSON.stringify({ key: KEY, origin: "provisioned", serverId: "s2" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.has(CLIENT_KEY)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
