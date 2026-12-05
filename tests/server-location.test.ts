import { describe, expect, it, vi, afterEach } from "vitest";
import { isPublicServerIp, normalizeServerHost, locateServer } from "../server/_core/serverLocation";
afterEach(() => vi.unstubAllGlobals());
describe("server country metadata", () => {
  it("rejects private, reserved IPs and malformed/credential-bearing hosts", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) expect(isPublicServerIp(ip)).toBe(false);
    expect(isPublicServerIp("8.8.8.8")).toBe(true);
    expect(isPublicServerIp("2606:4700:4700::1111")).toBe(true);
    for (const host of ["localhost", "user@host.example", "https://host.example", "example.com/path", "a..example", "127.0.0.1"]) expect(normalizeServerHost(host)).toBeNull();
    expect(normalizeServerHost("VPN.Example.com")).toBe("vpn.example.com");
  });
  it("queries only the fixed HTTPS geo provider with IP and caches country", async () => {
    const mock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, country: "Netherlands", country_code: "NL" })));
    vi.stubGlobal("fetch", mock);
    expect(await locateServer("8.8.4.4")).toEqual({ country: "Netherlands", countryCode: "NL" });
    expect(await locateServer("8.8.4.4")).toEqual({ country: "Netherlands", countryCode: "NL" });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0][0]).toBe("https://ipwho.is/8.8.4.4?fields=success,country,country_code");
  });
});
