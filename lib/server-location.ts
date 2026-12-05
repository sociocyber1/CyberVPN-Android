import { getApiBaseUrl } from "@/constants/oauth";

export function getServerHostname(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (!/^(?:hy2|hysteria2):$/u.test(url.protocol)) return null;
    return url.hostname.replace(/^\[|\]$/g, "");
  } catch { return null; }
}
const cache = new Map<string, string | null>();
export async function readServerCountry(uri: string): Promise<string | null> {
  const host = getServerHostname(uri);
  if (!host) return null;
  if (cache.has(host)) return cache.get(host)!;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(null); }, 4_000); });
  const country = await Promise.race([deadline, (async () => {
    try {
      const response = await fetch(`${getApiBaseUrl().replace(/\/+$/u, "")}/api/vpn/server-location?host=${encodeURIComponent(host)}`, { signal: controller.signal });
      if (!response.ok) return null;
      const data = await response.json();
      return typeof data.country === "string" && data.country.length <= 64 ? data.country as string : null;
    } catch { return null; }
  })()]);
  if (timer) clearTimeout(timer);
  cache.set(host, country);
  return country;
}
