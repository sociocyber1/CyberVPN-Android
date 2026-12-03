import type { Express, Request, Response } from "express";

const UPSTREAMS = [
  { id: "sociocyber", origin: "https://api.sociocyber.site" },
  { id: "sakuracraft", origin: "https://api.sakuracraft.tech" },
] as const;
const WINDOW_MS = 60_000;
const MAX_PER_CLIENT = 4;
const MAX_PER_IP = 15;
const clientAttempts = new Map<string, number[]>();
const ipAttempts = new Map<string, number[]>();

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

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

function findHysteriaUri(value: Json, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  if (typeof value === "string") {
    const match = value.trim().match(/(?:hy2|hysteria2?):\/\/[^\s"'<>]+/i);
    return match?.[0]?.replace(/[),.;]+$/u, "");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHysteriaUri(item, depth + 1);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    const prioritized = ["uri", "url", "key", "config", "client", "data", "result", "link", "qr"];
    for (const key of prioritized) {
      if (key in value) {
        const found = findHysteriaUri(value[key], depth + 1);
        if (found) return found;
      }
    }
    for (const item of Object.values(value)) {
      const found = findHysteriaUri(item, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

async function callUpstream(origin: string, action: "create" | "recreate", userId: string, apiKey: string) {
  const path = action === "create" ? "/api/create-client" : "/api/recreate-client";
  const body = action === "create" ? { email: userId, days: 0 } : { email: userId };
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`upstream returned ${response.status}`);
  let payload: Json;
  try { payload = JSON.parse(raw) as Json; } catch { payload = raw; }
  const key = findHysteriaUri(payload);
  if (!key) throw new Error("upstream response did not contain a Hysteria2 URI");
  return key;
}

export function registerClientProvisioningRoutes(app: Express) {
  app.post("/api/vpn/client-key", async (req: Request, res: Response) => {
    const action = req.body?.action;
    const userId = req.body?.userId;
    if ((action !== "create" && action !== "recreate") || typeof userId !== "string" || !/^[a-zA-Z0-9._-]{8,80}$/u.test(userId)) {
      res.status(400).json({ error: "Invalid provisioning request" });
      return;
    }
    if (!allowed(ipAttempts, req.ip || "unknown", MAX_PER_IP) || !allowed(clientAttempts, userId, MAX_PER_CLIENT)) {
      res.status(429).json({ error: "Too many requests; retry later" });
      return;
    }
    const apiKey = process.env.CYBERVPN_CLIENT_API_KEY;
    if (!apiKey) {
      res.status(503).json({ error: "Client provisioning is not configured" });
      return;
    }
    const failures: string[] = [];
    for (const upstream of UPSTREAMS) {
      try {
        const key = await callUpstream(upstream.origin, action, userId, apiKey);
        res.setHeader("Cache-Control", "no-store");
        res.json({ userId, key, serverId: upstream.id });
        return;
      } catch (error) {
        failures.push(`${upstream.id}: ${error instanceof Error ? error.message : "request failed"}`);
      }
    }
    console.error(`[ClientProvisioning] both upstreams failed (${failures.join("; ")})`);
    res.status(502).json({ error: "Не удалось получить ключ ни с одного сервера. Повторите позже." });
  });
}

export const __testing = { findHysteriaUri, allowed };
