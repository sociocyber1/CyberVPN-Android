import type { Express, Request, Response } from "express";

// Issuer IDs identify independent databases and must never be reassigned.
// s1/s2/s3 are future providers; only primary is deployed/enabled by default.
const PROVIDER_REGISTRY = [
  { id: "primary", origin: "https://api.sociocyber.site" },
  { id: "s1", origin: "https://api-s1.sociocyber.site" },
  { id: "s2", origin: "https://api-s2.sociocyber.site" },
  { id: "s3", origin: "https://api-s3.sociocyber.site" },
] as const;
const WINDOW_MS = 60_000;
const MAX_PER_CLIENT = 4;
const MAX_PER_IP = 15;
const UPSTREAM_TIMEOUT_MS = 8_000;
const TOTAL_TIMEOUT_MS = 24_000;
const RETRY_COOLDOWN_MS = 5_000;
const MAX_RESPONSE_LENGTH = 262_144;
const MAX_KEY_LENGTH = 16_384;
const clientAttempts = new Map<string, number[]>();
const ipAttempts = new Map<string, number[]>();
const retryAfter = new Map<string, number>();
type Action = "create" | "recreate";
type Provider = (typeof PROVIDER_REGISTRY)[number];
type ServerId = Provider["id"];
type ClientResult = { userId: string; key: string; serverId: ServerId; serverDomain: string };
const inFlight = new Map<string, { action: Action; serverId?: ServerId; promise: Promise<ClientResult> }>();

function enabledProviders(): readonly Provider[] | undefined {
  // Nonsecret, server-only, case-sensitive comma-separated registry IDs. Blank
  // means primary; a malformed/nonallowlisted entry disables provisioning rather
  // than silently falling back or interpreting configuration as an arbitrary URL.
  const configured = process.env.CYBERVPN_PROVISIONING_SERVERS?.trim();
  if (!configured) return [PROVIDER_REGISTRY[0]];
  const providers: Provider[] = [];
  for (const id of configured.split(",").map((value) => value.trim())) {
    const provider = PROVIDER_REGISTRY.find((entry) => entry.id === id);
    if (!provider) return undefined;
    if (!providers.includes(provider)) providers.push(provider);
  }
  return providers;
}

function allowed(map: Map<string, number[]>, key: string, max: number, now = Date.now()): boolean {
  const recent = (map.get(key) ?? []).filter((time) => now - time < WINDOW_MS);
  if (recent.length >= max) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  if (map.size > 10_000) {
    for (const [id, timestamps] of map) {
      if (timestamps.every((time) => now - time >= WINDOW_MS)) map.delete(id);
    }
  }
  return true;
}

/** Keep validation aligned with lib/client-provisioning.ts (no Expo dependencies here). */
function normalizeClientUri(raw: string): string | undefined {
  if (raw.length > MAX_KEY_LENGTH) return undefined;
  const trimmed = raw.trim();
  for (const match of trimmed.matchAll(/\b(?:hy2|hysteria2):\/\/[^\s"'<>`]+/gi)) {
    let key = match[0];
    if (key !== trimmed) key = key.replace(/[),.;]+$/u, "");
    if (/[\\\u0000-\u001f\u007f]/u.test(key) || /%(?![\da-f]{2})/i.test(key)) continue;
    try {
      const parsed = new URL(key);
      if (!/^(hy2|hysteria2):$/i.test(parsed.protocol) || !parsed.hostname || !parsed.username) continue;
      if (parsed.port && (!/^\d+$/u.test(parsed.port) || Number(parsed.port) < 1 || Number(parsed.port) > 65_535)) continue;
      if (parsed.pathname && parsed.pathname !== "/") continue;
      return key.replace(/^(hy2|hysteria2):/i, (scheme) => scheme.toLowerCase());
    } catch { /* Try the next candidate. */ }
  }
  return undefined;
}

function findHysteriaUri(value: unknown, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  if (typeof value === "string") return normalizeClientUri(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHysteriaUri(item, depth + 1);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const prioritized = ["hysteria2_url", "hy2_url", "uri", "url", "key", "config", "client", "data", "result", "link", "qr"];
    for (const key of prioritized) {
      if (key in record) {
        const found = findHysteriaUri(record[key], depth + 1);
        if (found) return found;
      }
    }
    for (const [key, item] of Object.entries(record)) {
      if (prioritized.includes(key)) continue;
      const found = findHysteriaUri(item, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

class UpstreamError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function callUpstream(origin: string, action: Action, userId: string, apiKey: string, timeoutMs: number): Promise<string> {
  const path = action === "create" ? "/api/create-client" : "/api/recreate-client";
  // Provider contract: USER_ID is the email; days=0 is create-only.
  const body = action === "create" ? { email: userId, days: 0 } : { email: userId };
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new UpstreamError("request timed out"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(`${origin}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
          body: JSON.stringify(body),
          // Never forward the provider secret through an unexpected redirect.
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) throw new UpstreamError(`upstream returned ${response.status}`, response.status);
        const contentLength = Number(response.headers.get("Content-Length"));
        if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_LENGTH) throw new UpstreamError("upstream response is too large");
        const raw = await response.text();
        if (raw.length > MAX_RESPONSE_LENGTH) throw new UpstreamError("upstream response is too large");
        let payload: unknown;
        try { payload = JSON.parse(raw); } catch { payload = raw; }
        const key = findHysteriaUri(payload);
        if (!key) throw new UpstreamError("upstream response did not contain a valid Hysteria2 URI");
        return key;
      })(),
      deadline,
    ]);
  } catch (error) {
    // Do not log raw provider bodies, keys, user IDs or arbitrary fetch errors.
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError("network request failed");
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function requestProviders(action: Action, userId: string, apiKey: string, enabled: readonly Provider[], serverId?: ServerId): Promise<ClientResult> {
  const failures: string[] = [];
  const expiresAt = Date.now() + TOTAL_TIMEOUT_MS;
  // Recreate only a known, enabled issuer. Missing/legacy/inactive issuers use
  // CREATE on current providers; never map an old ID onto a different database.
  const issuer = action === "recreate" ? enabled.find((upstream) => upstream.id === serverId) : undefined;
  const providers = issuer ? [issuer, ...enabled.filter((upstream) => upstream !== issuer)] : enabled;
  for (const upstream of providers) {
    if (Date.now() >= expiresAt) break;
    // One shared 8-second budget per provider includes any 409 recovery, so a
    // slow conflict cannot starve the next provider or extend the total budget.
    const providerExpiresAt = Math.min(expiresAt, Date.now() + UPSTREAM_TIMEOUT_MS);
    const call = (nextAction: Action) => {
      const remaining = providerExpiresAt - Date.now();
      if (remaining <= 0) return Promise.reject(new UpstreamError("request budget exceeded"));
      return callUpstream(upstream.origin, nextAction, userId, apiKey, remaining);
    };
    const providerAction = upstream === issuer ? "recreate" : "create";
    try {
      let key: string;
      try {
        key = await call(providerAction);
      } catch (error) {
        if (providerAction !== "create" || !(error instanceof UpstreamError) || error.status !== 409) throw error;
        // An earlier create may have succeeded before the app lost its response.
        // A same-server 409 establishes that the account exists there; recover
        // once, never blindly recreate an account on an unrelated provider.
        key = await call("recreate");
      }
      return { userId, key, serverId: upstream.id, serverDomain: new URL(upstream.origin).hostname };
    } catch (error) {
      failures.push(`${upstream.id}: ${error instanceof UpstreamError ? error.message : "request failed"}`);
    }
  }
  console.error(`[ClientProvisioning] all upstreams failed (${failures.join("; ")})`);
  throw new Error("Не удалось получить ключ ни с одного сервера. Повторите позже.");
}

function cooldown(res: Response, seconds: number, status = 429) {
  res.setHeader("Retry-After", String(Math.max(1, seconds)));
  res.status(status).json({ error: "Запрос ключа уже выполняется или был отправлен недавно. Повторите позже." });
}

export function registerClientProvisioningRoutes(app: Express) {
  app.post("/api/vpn/client-key", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const action = req.body?.action;
    const userId = req.body?.userId;
    const requestedServerId = req.body?.serverId;
    if ((action !== "create" && action !== "recreate") || typeof userId !== "string" || !/^[a-zA-Z0-9._-]{8,80}$/u.test(userId)
      || (requestedServerId !== undefined && !PROVIDER_REGISTRY.some((upstream) => upstream.id === requestedServerId))) {
      res.status(400).json({ error: "Invalid provisioning request" });
      return;
    }
    // CREATE ignores a supplied issuer and starts in configured provider order.
    // No URL supplied by a client is ever used to build a provider request.
    const serverId: ServerId | undefined = action === "recreate" ? requestedServerId : undefined;
    const apiKey = process.env.CYBERVPN_CLIENT_API_KEY?.trim();
    const providers = enabledProviders();
    if (!apiKey || !providers) {
      res.status(503).json({ error: "Client provisioning is not configured" });
      return;
    }
    if (!allowed(ipAttempts, req.ip || "unknown", MAX_PER_IP) || !allowed(clientAttempts, userId, MAX_PER_CLIENT)) {
      cooldown(res, Math.ceil(WINDOW_MS / 1000));
      return;
    }
    let pending = inFlight.get(userId);
    if (pending && (pending.action !== action || pending.serverId !== serverId)) {
      cooldown(res, Math.ceil(TOTAL_TIMEOUT_MS / 1000), 409);
      return;
    }
    if (!pending) {
      const cooldownKey = `${action}:${userId}`;
      const wait = (retryAfter.get(cooldownKey) ?? 0) - Date.now();
      if (wait > 0) {
        cooldown(res, Math.ceil(wait / 1000));
        return;
      }
      const promise = requestProviders(action, userId, apiKey, providers, serverId);
      pending = { action, serverId, promise };
      inFlight.set(userId, pending);
      const finish = () => {
        if (inFlight.get(userId)?.promise === promise) inFlight.delete(userId);
        retryAfter.set(cooldownKey, Date.now() + RETRY_COOLDOWN_MS);
        if (retryAfter.size > 10_000) {
          for (const [key, expires] of retryAfter) if (expires <= Date.now()) retryAfter.delete(key);
        }
      };
      void promise.then(finish, finish);
    }
    try {
      res.json(await pending.promise);
    } catch {
      res.status(502).json({ error: "Не удалось получить ключ ни с одного сервера. Повторите позже." });
    }
  });
}

export const __testing = {
  findHysteriaUri,
  allowed,
  resetState() {
    clientAttempts.clear();
    ipAttempts.clear();
    retryAfter.clear();
    inFlight.clear();
  },
};
