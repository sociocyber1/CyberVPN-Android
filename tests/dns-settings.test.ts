import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  CUSTOM_VPN_DNS_PROVIDER_ID,
  DEFAULT_VPN_DNS_SETTINGS,
  getCustomVpnDnsSettings,
  getVpnDnsProviderId,
  getVpnDnsSettingsForProvider,
  loadVpnDnsSettings,
  saveVpnDnsSettings,
  VPN_DNS_STORAGE_KEY,
  type VpnDnsSettings,
} from "../lib/dns-settings";
import { getPublicDnsPresetId, PUBLIC_DNS_PRESETS } from "../lib/dns-presets";

afterEach(() => vi.resetAllMocks());

function customSettings(text: string): VpnDnsSettings {
  const result = getCustomVpnDnsSettings(text);
  if (!result.ok) throw new Error(result.error);
  return result.settings;
}

describe("tunneled public DNS provider selection", () => {
  it("defaults to Google Public DNS over internal UDP carried by the VPN", () => {
    expect(DEFAULT_VPN_DNS_SETTINGS).toEqual({ transport: "udp", servers: ["8.8.8.8", "8.8.4.4"] });
    expect(getVpnDnsProviderId(DEFAULT_VPN_DNS_SETTINGS)).toBe("google");
  });

  it("offers common public resolver providers including OpenDNS and new stable IDs", () => {
    expect(PUBLIC_DNS_PRESETS.map((preset) => preset.id)).toEqual(["google", "cloudflare", "quad9", "opendns", "dns-sb", "dns4eu-unfiltered", "adguard"]);
    expect(new Set(PUBLIC_DNS_PRESETS.map((preset) => preset.id)).size).toBe(PUBLIC_DNS_PRESETS.length);
    expect(getVpnDnsSettingsForProvider("opendns")).toEqual({ transport: "udp", servers: ["208.67.222.222", "208.67.220.220"] });
  });

  it.each([
    ["dns-sb", ["185.222.222.222", "45.11.45.11"]],
    ["dns4eu-unfiltered", ["86.54.11.100", "86.54.11.200"]],
    ["adguard", ["94.140.14.14", "94.140.15.15"]],
  ])("uses officially documented numeric endpoints for %s", (providerId, servers) => {
    const settings = getVpnDnsSettingsForProvider(providerId as string);
    expect(settings).toEqual({ transport: "udp", servers });
    expect(getVpnDnsProviderId(settings)).toBe(providerId);
    expect(getCustomVpnDnsSettings(settings.servers.join("\n")).ok).toBe(true);
    expect(settings.servers.length).toBeLessThanOrEqual(2);
  });

  it("does not advertise DNS4EU as exempt from court-ordered blocking", () => {
    const preset = PUBLIC_DNS_PRESETS.find((item) => item.id === "dns4eu-unfiltered")!;
    expect(preset.name).toContain("Unfiltered");
    expect(preset.detail).toContain("по решению суда");
  });

  it("loads persisted provider settings", async () => {
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ transport: "udp", servers: ["9.9.9.9", "149.112.112.112"] }));
    await expect(loadVpnDnsSettings()).resolves.toEqual(getVpnDnsSettingsForProvider("quad9"));
  });

  it("migrates old DoT/DoH configuration to the matching public provider", async () => {
    const cloudflare = getVpnDnsSettingsForProvider("cloudflare");
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ transport: "https", servers: ["https://cloudflare-dns.com/dns-query"] }));
    await expect(loadVpnDnsSettings()).resolves.toEqual(cloudflare);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(cloudflare));
  });

  it.each([
    ["tls", "one.one.one.one", "cloudflare"],
    ["https", "https://dns.google/dns-query", "google"],
    ["tls", "dns.quad9.net", "quad9"],
    ["tcp", "208.67.222.222", "opendns"],
    ["udp", "86.54.11.200", "dns4eu-unfiltered"],
    ["https", "https://unknown.example/dns-query", "google"],
  ])("preserves legacy %s migration from %s to %s", async (transport, server, providerId) => {
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ transport, servers: [server] }));
    const expected = getVpnDnsSettingsForProvider(providerId);
    await expect(loadVpnDnsSettings()).resolves.toEqual(expected);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(expected));
  });

  it("saves only recognized UDP public resolver selections without custom identity", async () => {
    await saveVpnDnsSettings(getVpnDnsSettingsForProvider("cloudflare"));
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(getVpnDnsSettingsForProvider("cloudflare")));
    await expect(saveVpnDnsSettings({ transport: "udp", servers: ["203.0.113.2"] })).rejects.toThrow("Выберите публичный DNS-сервер");
  });

  it("does not classify mixed or unknown endpoints as Google or another public preset", async () => {
    expect(getPublicDnsPresetId(["203.0.113.2"])).toBe(CUSTOM_VPN_DNS_PROVIDER_ID);
    expect(getPublicDnsPresetId(["8.8.8.8", "203.0.113.2"])).toBe(CUSTOM_VPN_DNS_PROVIDER_ID);
    expect(getPublicDnsPresetId([])).toBe(CUSTOM_VPN_DNS_PROVIDER_ID);
    await expect(saveVpnDnsSettings({ transport: "udp", servers: ["8.8.8.8", "203.0.113.2"] })).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it("does not silently switch a custom provider choice to Google", () => {
    expect(() => getVpnDnsSettingsForProvider(CUSTOM_VPN_DNS_PROVIDER_ID)).toThrow("Введите IP-адреса");
  });
});

describe("custom tunneled DNS validation", () => {
  it.each([
    ["203.0.113.2", ["203.0.113.2"]],
    [" 1.1.1.1,\n8.8.8.8 ", ["1.1.1.1", "8.8.8.8"]],
    ["185.222.222.222; 2a09::", ["185.222.222.222", "2a09::"]],
    ["2001:DB8:0:0:0:0:0:1 2a11::", ["2001:db8:0:0:0:0:0:1", "2a11::"]],
    ["::1", ["::1"]],
    ["2001:db8::192.0.2.1", ["2001:db8::c000:201"]],
    ["::ffff:192.0.2.1", ["192.0.2.1"]],
    ["0:0:0:0:0:ffff:c000:201", ["192.0.2.1"]],
    ["1.1.1.1 1.1.1.1", ["1.1.1.1"]],
  ])("accepts and normalizes numeric literals: %s", (text, servers) => {
    expect(getCustomVpnDnsSettings(text as string)).toEqual({ ok: true, settings: { transport: "udp", servers, providerId: "custom" } });
  });

  it.each([
    "", " \n ", "dns.google", "dns.sb", "unfiltered.joindns4.eu",
    "https://dns.google/dns-query", "tls://1.1.1.1", "1.1.1.1:53",
    "[2a09::]:53", "[2a09::]", "fe80::1%eth0", "1.1.1.1/32",
    "256.1.1.1", "1.2.3", "1.2.3.4.5", "01.2.3.4", "0x7f000001", "2130706433",
    "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7::8", "2001::db8::1",
    "2001:db8:::1", "2001:db8::g", "12345::1", "2001:db8::256.0.0.1",
    "1.1.1.1 8.8.8.8 9.9.9.9", "1.1.1.1\ndns.google",
  ])("returns a useful validation error for invalid custom input: %s", (text) => {
    const result = getCustomVpnDnsSettings(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});

describe("custom DNS persistence", () => {
  it.each(["203.0.113.2", "2a09::\n2a11::", "203.0.113.2,2001:db8::53", "8.8.8.8", "8.8.8.8,1.1.1.1"])("round-trips custom endpoints and identity without Google migration: %s", async (text) => {
    const settings = customSettings(text);
    await saveVpnDnsSettings(settings);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(settings));
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify(settings));
    await expect(loadVpnDnsSettings()).resolves.toEqual(settings);
    expect(getVpnDnsProviderId(settings)).toBe("custom");
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["203.0.113.2"], ["8.8.8.8", "203.0.113.2"], ["2a09::", "2a11::"],
  ])("preserves legacy custom numeric endpoints: %j", async (...servers) => {
    const settings = customSettings(servers.join("\n"));
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ transport: "udp", servers }));
    await expect(loadVpnDnsSettings()).resolves.toEqual(settings);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(settings));
  });

  it("normalizes old custom transport to internal UDP without changing endpoints", async () => {
    const settings = customSettings("203.0.113.2 2001:db8::53");
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ ...settings, transport: "tcp" }));
    await expect(loadVpnDnsSettings()).resolves.toEqual(settings);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(VPN_DNS_STORAGE_KEY, JSON.stringify(settings));
  });

  it("preserves loaded custom endpoints when a migration write fails", async () => {
    const settings = customSettings("203.0.113.2");
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify({ transport: "udp", servers: settings.servers }));
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(loadVpnDnsSettings()).resolves.toEqual(settings);
  });

  it.each([
    ["dns.google"], ["https://dns.sb/dns-query"], ["[2a09::]:53"], ["203.0.113.2", "dns.sb"],
    ["1.1.1.1 8.8.8.8"], [], ["1.1.1.1", "8.8.8.8", "9.9.9.9"],
  ])("rejects invalid persisted custom address arrays without replacing stored data: %j", async (...servers) => {
    const settings: VpnDnsSettings = { transport: "udp", servers, providerId: "custom" };
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(JSON.stringify(settings));
    await expect(loadVpnDnsSettings()).resolves.toEqual(DEFAULT_VPN_DNS_SETTINGS);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await expect(saveVpnDnsSettings(settings)).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it.each(["tcp", "tls", "https"])("rejects saving exposed transport %s even for custom settings", async (transport) => {
    const invalid = { ...customSettings("203.0.113.2"), transport } as unknown as VpnDnsSettings;
    await expect(saveVpnDnsSettings(invalid)).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it.each([null, "not-json", "null", "{}", '{"servers":[1]}'])("safely falls back for missing or corrupt storage: %s", async (saved) => {
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(saved);
    const result = await loadVpnDnsSettings();
    expect(result).toEqual(DEFAULT_VPN_DNS_SETTINGS);
    expect(result.servers).not.toBe(DEFAULT_VPN_DNS_SETTINGS.servers);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });
});
