import AsyncStorage from "@react-native-async-storage/async-storage";
import { getPublicDnsPresetId, PUBLIC_DNS_PRESETS } from "./dns-presets";

// Ordinary DNS uses UDP inside the encrypted Hysteria tunnel; no transport choice is exposed.
export type VpnDnsTransport = "udp";
export type VpnDnsSettings = { transport: VpnDnsTransport; servers: string[]; providerId?: "custom" };
export type CustomVpnDnsSettingsResult =
  | { ok: true; settings: VpnDnsSettings; error?: never }
  | { ok: false; error: string; settings?: never };
export const VPN_DNS_STORAGE_KEY = "cybervpn.vpnDns.v1";
export const DEFAULT_VPN_DNS_SETTINGS: VpnDnsSettings = { transport: "udp", servers: ["8.8.8.8", "8.8.4.4"] };
export const DEFAULT_PUBLIC_DNS_ID = "google";
export const CUSTOM_VPN_DNS_PROVIDER_ID = "custom";
export const MAX_VPN_DNS_SERVERS = 2;

function isIpv4Literal(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function normalizeDnsIpLiteral(value: string): string | null {
  if (isIpv4Literal(value)) return value;
  let address = value.toLowerCase();
  // Convert an embedded IPv4 tail to hextets, which the native IPv6 validator accepts.
  if (address.includes(".")) {
    const separator = address.lastIndexOf(":");
    const tail = address.slice(separator + 1);
    if (separator < 0 || !isIpv4Literal(tail)) return null;
    const octets = tail.split(".").map(Number);
    address = `${address.slice(0, separator)}:${(octets[0] * 256 + octets[1]).toString(16)}:${(octets[2] * 256 + octets[3]).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): string[] | null => {
    if (!half) return [];
    return /^(?:[0-9a-f]{1,4})(?::[0-9a-f]{1,4})*$/.test(half) ? half.split(":") : null;
  };
  const left = parseHalf(halves[0]);
  const right = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (!left || !right) return null;
  const count = left.length + right.length;
  if (halves.length === 1 ? count !== 8 : count >= 8) return null;
  const groups = [...left, ...Array<string>(8 - count).fill("0"), ...right].map((group) => parseInt(group, 16));
  // Java treats IPv4-mapped IPv6 as Inet4Address. Use its equivalent IPv4 literal so
  // a valid custom address survives both the native validator and the Go IP parser.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  }
  return address;
}

/** Parse one or two IPv4/IPv6 literals separated by whitespace, commas or semicolons.
 * Never accepts hostnames, URLs, ports, CIDRs, brackets or IPv6 scope IDs.
 * Returns a Russian validation error suitable for the DNS TextInput/Save UI.
 */
export function getCustomVpnDnsSettings(text: string): CustomVpnDnsSettingsResult {
  const entries = text.trim().split(/[\s,;]+/).filter(Boolean);
  if (entries.length === 0) return { ok: false, error: "Введите один или два IP-адреса DNS-сервера." };
  if (entries.length > MAX_VPN_DNS_SERVERS) return { ok: false, error: "Укажите не более двух DNS-серверов." };
  const servers: string[] = [];
  for (const entry of entries) {
    const server = normalizeDnsIpLiteral(entry);
    if (server === null) {
      return { ok: false, error: `Некорректный DNS-сервер «${entry}». Введите IPv4 или IPv6 без имени домена, протокола и порта.` };
    }
    if (!servers.includes(server)) servers.push(server);
  }
  return { ok: true, settings: { transport: "udp", servers, providerId: CUSTOM_VPN_DNS_PROVIDER_ID } };
}

export function getVpnDnsProviderId(settings: VpnDnsSettings): string {
  return settings.providerId === CUSTOM_VPN_DNS_PROVIDER_ID ? CUSTOM_VPN_DNS_PROVIDER_ID : getPublicDnsPresetId(settings.servers);
}

export function getVpnDnsSettingsForProvider(providerId: string): VpnDnsSettings {
  if (providerId === CUSTOM_VPN_DNS_PROVIDER_ID) throw new Error("Введите IP-адреса своего DNS-сервера.");
  const preset = PUBLIC_DNS_PRESETS.find((item) => item.id === providerId) ?? PUBLIC_DNS_PRESETS[0];
  return { transport: "udp", servers: [...preset.servers] };
}

export async function loadVpnDnsSettings(): Promise<VpnDnsSettings> {
  try {
    const saved = await AsyncStorage.getItem(VPN_DNS_STORAGE_KEY);
    if (!saved) return { ...DEFAULT_VPN_DNS_SETTINGS, servers: [...DEFAULT_VPN_DNS_SETTINGS.servers] };
    const value: unknown = JSON.parse(saved);
    if (!value || typeof value !== "object") throw new Error("Invalid DNS settings");
    const record = value as { transport?: unknown; servers?: unknown; providerId?: unknown };
    if (!Array.isArray(record.servers) || !record.servers.every((item) => typeof item === "string")) throw new Error("Invalid DNS settings");
    const parsedCustom = getCustomVpnDnsSettings(record.servers.join("\n"));
    let settings: VpnDnsSettings;
    if (record.providerId === CUSTOM_VPN_DNS_PROVIDER_ID) {
      // Explicit custom identity always wins, even when its address belongs to a public preset.
      if (!parsedCustom.ok || record.servers.some((server) => normalizeDnsIpLiteral(server.trim()) === null)) throw new Error("Invalid custom DNS settings");
      settings = parsedCustom.settings;
    } else if (parsedCustom.ok && record.servers.every((server) => normalizeDnsIpLiteral(server.trim()) !== null) && getPublicDnsPresetId(record.servers) === CUSTOM_VPN_DNS_PROVIDER_ID) {
      // Preserve older numeric custom/mixed endpoints instead of silently replacing them with Google.
      settings = parsedCustom.settings;
    } else {
      // Migrate old transport choices to ordinary DNS carried inside the VPN tunnel.
      // Keep existing recognized public resolver/DoT/DoH migrations and fallback behavior.
      const oldServer = (record.servers[0] ?? "").toLowerCase();
      const preset = PUBLIC_DNS_PRESETS.find((item) => item.servers.includes(oldServer)) ??
        PUBLIC_DNS_PRESETS.find((item) => oldServer.includes("cloudflare-dns.com") || oldServer.includes("one.one.one.one") || oldServer.includes("1.1.1.1") ? item.id === "cloudflare" : false) ??
        PUBLIC_DNS_PRESETS.find((item) => oldServer.includes("dns.google") || oldServer.includes("8.8.8.8") ? item.id === "google" : false) ??
        PUBLIC_DNS_PRESETS.find((item) => oldServer.includes("dns.quad9.net") || oldServer.includes("9.9.9.9") ? item.id === "quad9" : false) ??
        PUBLIC_DNS_PRESETS.find((item) => oldServer.includes("opendns") || oldServer.includes("208.67.222.222") ? item.id === "opendns" : false);
      settings = getVpnDnsSettingsForProvider(preset?.id ?? DEFAULT_PUBLIC_DNS_ID);
    }
    if (record.transport !== settings.transport || record.providerId !== settings.providerId || JSON.stringify(record.servers) !== JSON.stringify(settings.servers)) {
      // A failed migration write must not discard otherwise valid loaded custom endpoints.
      try {
        await AsyncStorage.setItem(VPN_DNS_STORAGE_KEY, JSON.stringify(settings));
      } catch {
        // Return the validated settings even if storage is temporarily unavailable.
      }
    }
    return settings;
  } catch {
    return { ...DEFAULT_VPN_DNS_SETTINGS, servers: [...DEFAULT_VPN_DNS_SETTINGS.servers] };
  }
}

export async function saveVpnDnsSettings(settings: VpnDnsSettings): Promise<void> {
  if (settings.transport !== "udp" || !Array.isArray(settings.servers) || !settings.servers.every((server) => typeof server === "string")) {
    throw new Error("Выберите публичный DNS-сервер из списка или укажите IP-адреса своего DNS-сервера.");
  }
  if (settings.providerId === CUSTOM_VPN_DNS_PROVIDER_ID) {
    const parsed = getCustomVpnDnsSettings(settings.servers.join("\n"));
    if (!parsed.ok) throw new Error(parsed.error);
    if (settings.servers.some((server) => normalizeDnsIpLiteral(server.trim()) === null)) throw new Error("Укажите IP-адреса DNS-серверов без имени домена, протокола и порта.");
    await AsyncStorage.setItem(VPN_DNS_STORAGE_KEY, JSON.stringify(parsed.settings));
    return;
  }
  const providerId = getPublicDnsPresetId(settings.servers);
  if (settings.servers.length > MAX_VPN_DNS_SERVERS || providerId === CUSTOM_VPN_DNS_PROVIDER_ID) {
    throw new Error("Выберите публичный DNS-сервер из списка или укажите IP-адреса своего DNS-сервера.");
  }
  await AsyncStorage.setItem(VPN_DNS_STORAGE_KEY, JSON.stringify(getVpnDnsSettingsForProvider(providerId)));
}
