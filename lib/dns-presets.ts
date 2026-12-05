export type PublicDnsPreset = {
  id: string;
  name: string;
  detail: string;
  servers: string[];
};

// Numeric resolver addresses are sent by the Go resolver inside the encrypted Hysteria tunnel.
// Additional provider endpoints verified against official sources:
// https://dns.sb/servers/
// https://joindns4.eu/for-public (Unfiltered; court-ordered blocks still apply)
// https://adguard-dns.io/kb/general/dns-providers/ (AdGuard DNS Default)
export const PUBLIC_DNS_PRESETS: PublicDnsPreset[] = [
  { id: "google", name: "Google Public DNS", detail: "Публичный рекурсивный DNS", servers: ["8.8.8.8", "8.8.4.4"] },
  { id: "cloudflare", name: "Cloudflare 1.1.1.1", detail: "Без фильтрации контента", servers: ["1.1.1.1", "1.0.0.1"] },
  { id: "quad9", name: "Quad9 Secure", detail: "Блокирует известные вредоносные домены", servers: ["9.9.9.9", "149.112.112.112"] },
  { id: "opendns", name: "OpenDNS Home", detail: "Рекурсивный DNS от Cisco", servers: ["208.67.222.222", "208.67.220.220"] },
  { id: "dns-sb", name: "DNS.SB", detail: "DNSSEC, без журналирования запросов", servers: ["185.222.222.222", "45.11.45.11"] },
  { id: "dns4eu-unfiltered", name: "DNS4EU Unfiltered", detail: "Без фильтрации контента; блокировки по решению суда сохраняются", servers: ["86.54.11.100", "86.54.11.200"] },
  { id: "adguard", name: "AdGuard DNS", detail: "Блокирует рекламу, трекеры и фишинг", servers: ["94.140.14.14", "94.140.15.15"] },
];

export function getPublicDnsPresetId(servers: string[]): string {
  // A mixed provider/custom list must not be mistaken for a public preset and lose endpoints.
  return PUBLIC_DNS_PRESETS.find((preset) => servers.length > 0 && servers.every((server) => preset.servers.includes(server)))?.id ?? "custom";
}
