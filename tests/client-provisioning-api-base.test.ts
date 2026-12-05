import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  constants: { expoConfig: { extra: {} as Record<string, string | undefined> } },
  platform: { OS: "android" },
}));
vi.mock("expo-constants", () => ({ default: mocks.constants }));
vi.mock("expo-linking", () => ({ createURL: vi.fn(), canOpenURL: vi.fn(), openURL: vi.fn() }));
vi.mock("react-native", () => ({ Platform: mocks.platform }));

beforeEach(() => {
  vi.resetModules();
  mocks.constants.expoConfig.extra = {};
  mocks.platform.OS = "android";
  vi.stubEnv("EXPO_PUBLIC_API_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("provisioning API base resolution", () => {
  it("prefers a nonempty baked Expo API base and strips all trailing slashes", async () => {
    mocks.constants.expoConfig.extra.apiBaseUrl = "  https://release.example.test///  ";
    vi.stubEnv("EXPO_PUBLIC_API_BASE_URL", "https://other.example.test");
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe("https://release.example.test");
  });

  it("does not let empty Expo extra mask EXPO_PUBLIC_API_BASE_URL", async () => {
    mocks.constants.expoConfig.extra.apiBaseUrl = " ";
    vi.stubEnv("EXPO_PUBLIC_API_BASE_URL", "https://release.example.test/");
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe("https://release.example.test");
  });

  it("does not invent a native API URL when the release lacks configuration", async () => {
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe("");
  });

  it("derives API port forwarding from web Metro preview hostname", async () => {
    mocks.platform.OS = "web";
    vi.stubGlobal("window", { location: { protocol: "https:", hostname: "8081-sandbox.example.test", port: "" } });
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe("https://3000-sandbox.example.test");
  });

  it.each(["localhost", "127.0.0.1"])("derives local web API address for %s:8081", async (hostname) => {
    mocks.platform.OS = "web";
    vi.stubGlobal("window", { location: { protocol: "http:", hostname, port: "8081" } });
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe(`http://${hostname}:3000`);
  });

  it("leaves deployed web routes same-origin", async () => {
    mocks.platform.OS = "web";
    vi.stubGlobal("window", { location: { protocol: "https:", hostname: "release.example.test", port: "" } });
    const { getApiBaseUrl } = await import("../constants/oauth");
    expect(getApiBaseUrl()).toBe("");
  });
});
