import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { getApiBaseUrl } from "@/constants/oauth";

const USER_ID_KEY = "cybervpn_user_id_v1";
const CLIENT_KEY = "cybervpn_client_key_v1";

export type ProvisionAction = "create" | "recreate";
export type ProvisionedClient = { userId: string; key: string; serverId: string };

export async function getClientUserId(): Promise<string> {
  const stored = await SecureStore.getItemAsync(USER_ID_KEY);
  if (stored) return stored;
  const userId = Crypto.randomUUID();
  await SecureStore.setItemAsync(USER_ID_KEY, userId);
  return userId;
}

export function normalizeClientKey(raw: string): string | null {
  const match = raw.trim().match(/(?:hy2|hysteria2?):\/\/[^\s"'<>]+/i);
  return match?.[0]?.replace(/[),.;]+$/u, "") ?? null;
}

export async function readStoredClientKey(): Promise<string | null> {
  return SecureStore.getItemAsync(CLIENT_KEY);
}

export async function storeClientKey(raw: string): Promise<string> {
  const key = normalizeClientKey(raw);
  if (!key) throw new Error("Не найден ключ Hysteria2. Нужна ссылка вида hy2:// или hysteria2://.");
  await SecureStore.setItemAsync(CLIENT_KEY, key);
  return key;
}

export async function provisionClient(action: ProvisionAction): Promise<ProvisionedClient> {
  const base = getApiBaseUrl();
  if (!base) throw new Error("API CyberVPN не настроен. Подключитесь к интернету и повторите запрос.");
  const userId = await getClientUserId();
  const response = await fetch(`${base}/api/vpn/client-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, userId }),
  });
  const payload = await response.json().catch(() => null) as { userId?: string; key?: string; serverId?: string; error?: string } | null;
  if (!response.ok || !payload?.key) throw new Error(payload?.error || "Не удалось получить ключ клиента.");
  const key = await storeClientKey(payload.key);
  return { userId, key, serverId: payload.serverId ?? "unknown" };
}
