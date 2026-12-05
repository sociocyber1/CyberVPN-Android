import type { Express } from "express";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const reservedV4 = new BlockList();
const reservedV6 = new BlockList();
for (const [ip, mask] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) reservedV4.addSubnet(ip, mask, "ipv4");
for (const [ip, mask] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["::ffff:0:0", 96]] as const) reservedV6.addSubnet(ip, mask, "ipv6");
export function isPublicServerIp(ip: string): boolean {
  const version = isIP(ip);
  return !!version && !(version === 4 ? reservedV4.check(ip, "ipv4") : reservedV6.check(ip, "ipv6"));
}
export function normalizeServerHost(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 253) return null;
  const host = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicServerIp(host) ? host : null;
  if (!host.includes(".") || !host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return null;
  return host;
}
type Location = { country?: string; countryCode?: string };
const cache = new Map<string, { until: number; value: Location }>();
const pending = new Map<string, Promise<Location>>();

export async function locateServer(host: string): Promise<Location> {
  const cached = cache.get(host);
  if (cached && cached.until > Date.now()) return cached.value;
  if (pending.has(host)) return pending.get(host)!;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Location>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve({}); }, 2_500); });
  const work = Promise.race([deadline, (async (): Promise<Location> => {
    const ip = isIP(host) ? host : (await lookup(host, { family: 4 })).address;
    if (!isPublicServerIp(ip)) return {};
    // Query only a fixed HTTPS geolocation service. Never connect to supplied host.
    // No URI/auth/USER_ID/client IP is forwarded. Country is approximate IP metadata.
    const response = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country,country_code`, { signal: controller.signal, redirect: "error" });
    if (!response.ok) return {};
    const body = await response.text();
    if (body.length > 4_096) return {};
    const data = JSON.parse(body);
    return data.success === true && typeof data.country === "string" && data.country.length <= 64 && /^[A-Z]{2}$/u.test(data.country_code)
      ? { country: data.country, countryCode: data.country_code } : {};
  })().catch((): Location => ({}))]).then((value) => {
    if (timer) clearTimeout(timer);
    if (cache.size >= 1_000) cache.delete(cache.keys().next().value!);
    cache.set(host, { value, until: Date.now() + (value.country ? 86_400_000 : 600_000) });
    return value;
  });
  pending.set(host, work);
  void work.finally(() => pending.delete(host));
  return work;
}

export function registerServerLocationRoutes(app: Express) {
  const attempts = new Map<string, { count: number; until: number }>();
  app.get("/api/vpn/server-location", async (req, res) => {
    const host = normalizeServerHost(req.query.host);
    if (!host) { res.status(400).json({ error: "Invalid server host" }); return; }
    const client = req.ip || "unknown";
    const current = attempts.get(client);
    const attempt = current && current.until > Date.now() ? current : { count: 0, until: Date.now() + 60_000 };
    if (++attempt.count > 30) { res.setHeader("Retry-After", "60"); res.status(429).json({}); return; }
    if (attempts.size > 10_000) attempts.clear();
    attempts.set(client, attempt);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.json(await locateServer(host));
  });
}
