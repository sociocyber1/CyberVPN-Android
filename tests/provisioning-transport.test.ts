import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ platform: { OS: "android" }, native: vi.fn() }));
vi.mock("react-native", () => ({ Platform: mocks.platform }));
vi.mock("../lib/vpn-native", () => ({ requestClientKeyNative: mocks.native }));
import { postClientKey } from "../lib/provisioning-transport";
beforeEach(() => { vi.clearAllMocks(); mocks.platform.OS = "android"; vi.stubGlobal("fetch", vi.fn()); });
afterEach(() => vi.unstubAllGlobals());
describe("network-bound provisioning transport", () => {
  it("uses native on Android and converts JSON/status/Retry-After", async () => {
    mocks.native.mockResolvedValue({ status: 429, body: '{"error":"busy"}', retryAfter: "24" });
    const response = await postClientKey("https://backend.test", "{}", new AbortController().signal);
    expect(response.ok).toBe(false); expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("24"); expect(await response.json()).toEqual({ error: "busy" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not fall back to a dead TUN/default fetch when native fails", async () => {
    mocks.native.mockRejectedValue(new Error("no physical network"));
    await expect(postClientKey("https://backend.test", "{}", new AbortController().signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("never returns a late result after outer request cancellation", async () => {
    const controller = new AbortController();
    mocks.native.mockImplementation(async () => { controller.abort(); return { status: 200, body: '{}' }; });
    await expect(postClientKey("https://backend.test", "{}", controller.signal)).rejects.toThrow("cancelled");
  });
  it("keeps ordinary HTTP fetch only for Web", async () => {
    mocks.platform.OS = "web";
    vi.mocked(fetch).mockResolvedValue(new Response("{}"));
    await postClientKey("https://backend.test", "{}", new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(1); expect(mocks.native).not.toHaveBeenCalled();
  });
});
