import { describe, expect, it } from "vitest";
import { availableServers, CLIENT_SERVER_ID, resolveSelectedServer, shouldRefreshPersonalKey } from "../lib/server-selection";
const key = "hy2://example@127.0.0.1:443";
const feed = [{ id: "feed-server", name: "Public", uri: "hy2://other@127.0.0.2:443" }];

describe("VPN server selection independent of public README", () => {
  it("allows a custom key with an empty public list", () => {
    const servers = availableServers([], key, "imported");
    expect(resolveSelectedServer(servers, null)).toEqual({ id: CLIENT_SERVER_ID, name: "Мой ключ", uri: key });
  });
  it("adds provisioned key as a selectable server", () => {
    expect(availableServers(feed, key, "provisioned").map((item) => item.name)).toEqual(["Персональный сервер", "Public"]);
  });
  it("does not override user's explicit public server selection with personal key", () => {
    const servers = availableServers(feed, key, "provisioned");
    expect(resolveSelectedServer(servers, "feed-server")?.uri).toBe(feed[0].uri);
  });
  it("never refreshes imported key or unrelated feed server after errors", () => {
    expect(shouldRefreshPersonalKey("error", CLIENT_SERVER_ID, "imported")).toBe(false);
    expect(shouldRefreshPersonalKey("error", "feed-server", "provisioned")).toBe(false);
    expect(shouldRefreshPersonalKey("connected", CLIENT_SERVER_ID, "provisioned")).toBe(false);
    expect(shouldRefreshPersonalKey("error", CLIENT_SERVER_ID, "provisioned")).toBe(true);
  });
});
