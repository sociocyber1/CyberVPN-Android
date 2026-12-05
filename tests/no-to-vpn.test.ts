import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

import { DEFAULT_NO_TO_VPN_SETTINGS, loadNoToVpnSettings, parseDomainSuffixes, parseNoToVpnSites, saveNoToVpnSettings } from "../lib/no-to-vpn";

describe("NoToVPN defaults and migration", () => {
  it("starts disabled with the requested site-only suggestions", () => {
    expect(DEFAULT_NO_TO_VPN_SETTINGS).toEqual({ enabled: false, suffixes: [], sites: [".vk.ru", ".mail.ru", ".yandex.ru", ".ozon.ru", ".wildberries.ru", ".market.yandex.ru", ".megamarket.ru", ".aliexpress.ru"] });
  });

  it("clears the exact old built-in prefill instead of treating it as user rules", async () => {
    const storage = await import("@react-native-async-storage/async-storage");
    vi.mocked(storage.default.getItem).mockResolvedValueOnce(JSON.stringify({
      enabled: true,
      suffixes: [".ru", ".kz", ".eu"],
      sites: ["gosuslugi.ru", "government.ru", "nalog.gov.ru", "kremlin.ru"],
    }));
    expect(await loadNoToVpnSettings()).toEqual(DEFAULT_NO_TO_VPN_SETTINGS);
    expect(storage.default.setItem).toHaveBeenCalledWith("cybervpn.noToVpn.v1", JSON.stringify(DEFAULT_NO_TO_VPN_SETTINGS));
  });
});

describe("NoToVPN domain suffixes", () => {
  it("normalizes the confirmed local suffix examples and removes duplicates", () => {
    expect(parseDomainSuffixes(".ru, .kz; .eu\n*.RU")).toEqual({
      ok: true,
      suffixes: [".ru", ".kz", ".eu"],
    });
  });

  it("converts internationalized domains to IDNA ASCII", () => {
    expect(parseDomainSuffixes(".рф, bücher.example")).toEqual({
      ok: true,
      suffixes: [".xn--p1ai", ".xn--bcher-kva.example"],
    });
  });

  it("allows an empty list when the feature is disabled", () => {
    expect(parseDomainSuffixes("  , ;\n ")).toEqual({ ok: true, suffixes: [] });
  });

  it.each([".", "example.ru/path", "bad..domain", "192.0.2.4", "*.", "-bad.example"]) (
    "rejects malformed suffix %s",
    (input) => {
      expect(parseDomainSuffixes(input).ok).toBe(false);
    },
  );
});

describe("NoToVPN exact site list", () => {
  it("keeps exact host entries separate from explicit subdomain suffixes", () => {
    expect(parseNoToVpnSites("gosuslugi.ru, *.nalog.gov.ru, .government.ru")).toEqual({
      ok: true,
      domains: ["gosuslugi.ru", ".nalog.gov.ru", ".government.ru"],
    });
  });

  it("normalizes internationalized hostnames and rejects URLs/paths", () => {
    expect(parseNoToVpnSites("пример.рф")).toEqual({ ok: true, domains: ["xn--e1afmkfd.xn--p1ai"] });
    expect(parseNoToVpnSites("https://example.ru").ok).toBe(false);
    expect(parseNoToVpnSites("example.ru/path").ok).toBe(false);
  });
});

describe("NoToVPN site-only zone protection", () => {
  it.each([".ru", ".kz", "*.eu", "ru"])("rejects a bare domain zone %s", (zone) => {
    expect(parseNoToVpnSites(zone).ok).toBe(false);
  });
  it("removes legacy zones without losing explicit sites", async () => {
    const storage = await import("@react-native-async-storage/async-storage");
    vi.mocked(storage.default.getItem).mockResolvedValueOnce(JSON.stringify({ enabled: true, suffixes: [".ru", ".kz"], sites: ["example.ru"] }));
    expect(await loadNoToVpnSettings()).toEqual({ enabled: true, suffixes: [], sites: ["example.ru"] });
  });
});

describe("NoToVPN empty policy", () => {
  it("can be enabled with no user rules and saves no direct routes", async () => {
    const storage = await import("@react-native-async-storage/async-storage");
    await expect(saveNoToVpnSettings({ enabled: true, suffixes: [], sites: [] })).resolves.toBeUndefined();
    expect(storage.default.setItem).toHaveBeenCalledWith("cybervpn.noToVpn.v1", JSON.stringify({ enabled: true, suffixes: [], sites: [] }));
  });
});

describe("NoToVPN combined Android rule limit", () => {
  it("rejects a site-only list exceeding 400 rules", async () => {
    const sites = Array.from({ length: 401 }, (_, index) => `site${index}.example`);
    await expect(saveNoToVpnSettings({ enabled: false, suffixes: [], sites })).rejects.toThrow("не более 400 сайтов");
  });
});
