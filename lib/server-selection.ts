import type { ServerConfig } from "./config-feed";

export const CLIENT_SERVER_ID = "local-client-key";

export function availableServers(feed: ServerConfig[], clientKey: string | null, origin: "provisioned" | "imported"): ServerConfig[] {
  if (!clientKey) return feed;
  return [{ id: CLIENT_SERVER_ID, name: origin === "provisioned" ? "Персональный сервер" : "Мой ключ", uri: clientKey }, ...feed.filter((server) => server.uri !== clientKey)];
}

export function resolveSelectedServer(servers: ServerConfig[], selected: string | null): ServerConfig | undefined {
  return servers.find((server) => server.id === selected) ?? servers[0];
}

export function shouldRefreshPersonalKey(state: string, selectedId: string | undefined, origin: "provisioned" | "imported"): boolean {
  return state === "error" && selectedId === CLIENT_SERVER_ID && origin === "provisioned";
}
