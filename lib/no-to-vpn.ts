import AsyncStorage from "@react-native-async-storage/async-storage";

export type NoToVpnSettings = { enabled: boolean; suffixes: string[]; sites: string[] };
export type DomainParseResult = { ok: true; domains: string[] } | { ok: false; error: string };
export type SuffixParseResult = { ok: true; suffixes: string[] } | { ok: false; error: string };

export const NO_TO_VPN_STORAGE_KEY = "cybervpn.noToVpn.v1";
export const DEFAULT_NO_TO_VPN_SITES = [
  ".vk.ru",
  ".mail.ru",
  ".yandex.ru",
  ".ozon.ru",
  ".wildberries.ru",
  ".market.yandex.ru",
  ".megamarket.ru",
  ".aliexpress.ru",
];
export const DEFAULT_NO_TO_VPN_SETTINGS: NoToVpnSettings = {
  enabled: false,
  suffixes: [],
  sites: DEFAULT_NO_TO_VPN_SITES,
};
export const MAX_NO_TO_VPN_RULES = 400;
const LEGACY_DEFAULT_SUFFIXES = [".ru", ".kz", ".eu"];
const LEGACY_DEFAULT_SITES = ["gosuslugi.ru", "government.ru", "nalog.gov.ru", "kremlin.ru"];

function normalizeDomain(entry: string): string | null {
  if (!entry || /[\s/:?#@\\]/u.test(entry)) return null;
  try {
    const ascii = new URL(`https://${entry}/`).hostname.toLowerCase().replace(/\.$/u, "");
    const labels = ascii.split(".");
    return ascii.length <= 253 && labels.every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) && !labels.every((label) => /^\d+$/u.test(label)) ? ascii : null;
  } catch { return null; }
}

// Legacy API retained for migration/tests only. The current UI and settings model never use zones.
export function parseDomainSuffixes(input: string): SuffixParseResult {
  const entries = input.split(/[\s,;]+/u).map((x) => x.trim()).filter(Boolean);
  if (entries.length > MAX_NO_TO_VPN_RULES) return { ok: false, error: `Можно указать не более ${MAX_NO_TO_VPN_RULES} доменных зон.` };
  const suffixes: string[] = [];
  for (const entry of entries) {
    const raw = entry.startsWith("*.") ? entry.slice(2) : entry.startsWith(".") ? entry.slice(1) : entry;
    const domain = normalizeDomain(raw);
    if (!domain) return { ok: false, error: `Некорректная доменная зона: ${entry}` };
    const suffix = `.${domain}`;
    if (!suffixes.includes(suffix)) suffixes.push(suffix);
  }
  return { ok: true, suffixes };
}

export function parseNoToVpnSites(input: string): DomainParseResult {
  const entries = input.split(/[\s,;]+/u).map((x) => x.trim()).filter(Boolean);
  if (entries.length > MAX_NO_TO_VPN_RULES) return { ok: false, error: `Можно указать не более ${MAX_NO_TO_VPN_RULES} сайтов.` };
  const domains: string[] = [];
  for (const entry of entries) {
    if (/^https?:\/\//iu.test(entry)) return { ok: false, error: `Укажите сайт без протокола и пути: ${entry}` };
    const suffix = entry.startsWith(".") || entry.startsWith("*.");
    const raw = entry.startsWith("*.") ? entry.slice(2) : entry.startsWith(".") ? entry.slice(1) : entry;
    const domain = normalizeDomain(raw);
    if (!domain || !domain.includes(".")) return { ok: false, error: `Укажите сайт, а не доменную зону: ${entry}` };
    const normalized = suffix ? `.${domain}` : domain;
    if (!domains.includes(normalized)) domains.push(normalized);
  }
  return { ok: true, domains };
}

export async function loadNoToVpnSettings(): Promise<NoToVpnSettings> {
  try {
    const saved = await AsyncStorage.getItem(NO_TO_VPN_STORAGE_KEY);
    if (!saved) return { ...DEFAULT_NO_TO_VPN_SETTINGS, suffixes: [], sites: [...DEFAULT_NO_TO_VPN_SITES] };
    const value: unknown = JSON.parse(saved);
    if (!value || typeof value !== "object") throw new Error("Invalid settings");
    const record = value as { enabled?: unknown; suffixes?: unknown; sites?: unknown };
    if (typeof record.enabled !== "boolean" || (record.suffixes !== undefined && (!Array.isArray(record.suffixes) || !record.suffixes.every((x) => typeof x === "string"))) || (record.sites !== undefined && (!Array.isArray(record.sites) || !record.sites.every((x) => typeof x === "string")))) throw new Error("Invalid settings");
    const parsedSites = parseNoToVpnSites((record.sites ?? []).join(" "));
    const parsedZones = parseDomainSuffixes((record.suffixes ?? []).join(" "));
    if (!parsedSites.ok || !parsedZones.ok) throw new Error("Invalid legacy rules");
    const same = (left: string[], right: string[]) => left.length === right.length && left.every((value) => right.includes(value));
    // Replace the previous broad built-in zones and suggestions with the new, narrower defaults.
    if (same(parsedZones.suffixes, LEGACY_DEFAULT_SUFFIXES) && same(parsedSites.domains, LEGACY_DEFAULT_SITES)) {
      const defaults = { enabled: false, suffixes: [], sites: [...DEFAULT_NO_TO_VPN_SITES] };
      await AsyncStorage.setItem(NO_TO_VPN_STORAGE_KEY, JSON.stringify(defaults));
      return defaults;
    }
    // Drop country-code/zone rules but preserve user-entered site rules.
    const normalized = { enabled: record.enabled, suffixes: [], sites: parsedSites.domains };
    if (record.suffixes?.length || record.sites === undefined) {
      await AsyncStorage.setItem(NO_TO_VPN_STORAGE_KEY, JSON.stringify(normalized));
    }
    return normalized;
  } catch {
    return { ...DEFAULT_NO_TO_VPN_SETTINGS, suffixes: [], sites: [...DEFAULT_NO_TO_VPN_SITES] };
  }
}

export async function saveNoToVpnSettings(settings: NoToVpnSettings): Promise<void> {
  const sites = parseNoToVpnSites(settings.sites.join(" "));
  if (!sites.ok) throw new Error(sites.error);
  if (sites.domains.length > MAX_NO_TO_VPN_RULES) throw new Error(`Можно сохранить не более ${MAX_NO_TO_VPN_RULES} сайтов NoToVPN.`);
  await AsyncStorage.setItem(NO_TO_VPN_STORAGE_KEY, JSON.stringify({ enabled: settings.enabled, suffixes: [], sites: sites.domains }));
}
