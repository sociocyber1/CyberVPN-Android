import AsyncStorage from "@react-native-async-storage/async-storage";

const README_URL = "https://raw.githubusercontent.com/sociocyber1/txt/main/README.md";
const CACHE_KEY = "cybervpn.configs.v1";
const REQUEST_TIMEOUT_MS = 10_000;
export type ServerConfig = { id: string; name: string; uri: string };

function displayName(uri: string, index: number): string {
  const fragment = uri.split("#")[1];
  if (!fragment) return `Сервер ${index + 1}`;
  try { return decodeURIComponent(fragment).trim().replace(/-[a-z0-9]{6,}-[^\s]+$/i, "").trim() || `Сервер ${index + 1}`; }
  catch { return `Сервер ${index + 1}`; }
}
/** UI/native profile IDs must not contain the URI's credentials. Not an auth hash. */
function feedId(uri: string): string {
  let first = 2166136261, second = 5381;
  for (const char of uri) { first = Math.imul(first ^ char.charCodeAt(0), 16777619); second = Math.imul(second, 33) ^ char.charCodeAt(0); }
  return `feed-${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}
function normalizeMarkdownLink(line: string): string | null {
  const match = line.match(/(?:hy2|hysteria2):\/\/\s*\[([^\]]+)\]\((mailto:[^)]+)\)\s*:(\d+)(\?[^\s]*)?/i);
  if (!match) return null;
  const [credential, linkedHost] = match[1].split("@");
  const host = linkedHost || match[2].replace(/^mailto:[^@]+@/, "");
  return credential && host ? `hy2://${credential}@${host}:${match[3]}${match[4] ?? ""}` : null;
}
function canonicalUri(raw: string): string | null {
  try {
    const parsed = new URL(raw.replace(/[),.;]+$/, ""));
    if (!/^(?:hy2|hysteria2):$/i.test(parsed.protocol) || !parsed.hostname || !parsed.username || !parsed.port || (parsed.pathname && parsed.pathname !== "/")) return null;
    return parsed.toString().replace(/^(?:hy2|hysteria2):/i, (scheme) => scheme.toLowerCase());
  } catch { return null; }
}
export function parseConfigs(markdown: string): ServerConfig[] {
  const configs: ServerConfig[] = [];
  const seen = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const candidates = [...line.matchAll(/(?:hy2|hysteria2):\/\/[^\s<>"'`]+/gi)].map((match) => match[0]);
    const legacy = normalizeMarkdownLink(line);
    if (legacy) candidates.push(legacy);
    for (const raw of candidates) {
      const uri = canonicalUri(raw);
      if (!uri) continue;
      const dedup = uri.replace(/^hysteria2:/, "hy2:");
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      configs.push({ id: feedId(dedup), name: displayName(uri, configs.length), uri });
    }
  }
  return configs;
}
export async function readCachedConfigs(): Promise<ServerConfig[]> {
  try {
    const stored = await AsyncStorage.getItem(CACHE_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item.uri !== "string" || typeof item.name !== "string") return [];
      const uri = canonicalUri(item.uri);
      return uri ? [{ id: feedId(uri.replace(/^hysteria2:/, "hy2:")), name: item.name, uri }] : [];
    });
  } catch { return []; }
}
export async function refreshConfigs(): Promise<ServerConfig[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Публичный список не ответил за 10 секунд")); }, REQUEST_TIMEOUT_MS); });
  try {
    const configs = await Promise.race([deadline, (async () => {
      // Simple GET avoids raw.githubusercontent.com rejecting CORS preflight.
      const response = await fetch(`${README_URL}?_=${Date.now()}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`Не удалось загрузить README: HTTP ${response.status}`);
      const result = parseConfigs(await response.text());
      if (!result.length) throw new Error("В README не найдены допустимые ссылки hy2:// или hysteria2://");
      return result;
    })()]);
    // A cache write failure must not discard successfully downloaded server choices.
    try { await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(configs)); } catch { /* Keep the downloaded choices. */ }
    return configs;
  } finally { if (timer) clearTimeout(timer); }
}
