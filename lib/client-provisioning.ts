import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { getApiBaseUrl } from "@/constants/oauth";
import { postClientKey, type ProvisioningResponse } from "./provisioning-transport";

const USER_ID_KEY = "cybervpn_user_id_v1";
const CLIENT_KEY = "cybervpn_client_key_v1";
const REQUEST_TIMEOUT_MS = 35_000; // Covers the complete response and backend's 24-second provider budget.
const RETRY_COOLDOWN_MS = 5_000;
const MAX_KEY_LENGTH = 16_384;
const USER_ID_PATTERN = /^[a-zA-Z0-9._-]{8,80}$/u;
const SERVER_DOMAINS = {
  primary: "api.sociocyber.site",
  s1: "api-s1.sociocyber.site",
  s2: "api-s2.sociocyber.site",
  s3: "api-s3.sociocyber.site",
} as const;

export type ProvisionAction = "create" | "recreate";
export type ClientKeyOrigin = "provisioned" | "imported";
export type ClientServerId = keyof typeof SERVER_DOMAINS;
export type ProvisionedClient = { userId: string; key: string; serverId: ClientServerId; serverDomain?: string };
export type StoredClientKey = { key: string; origin: ClientKeyOrigin; serverId?: ClientServerId };

function isServerId(value: unknown): value is ClientServerId {
  return value === "primary" || value === "s1" || value === "s2" || value === "s3";
}

let userIdInFlight: Promise<string> | undefined;
let provisionInFlight: { action: ProvisionAction; promise: Promise<ProvisionedClient> } | undefined;
const retryAfter = new Map<ProvisionAction, number>();
let importRevision = 0;
let keyWriteQueue: Promise<unknown> = Promise.resolve();

export function getClientUserId(): Promise<string> {
  if (userIdInFlight) return userIdInFlight;
  // Serialize the read/generate/write sequence so simultaneous mount/button calls
  // cannot create different provider accounts for the same installation.
  const pending = (async () => {
    const stored = await SecureStore.getItemAsync(USER_ID_KEY);
    if (stored && USER_ID_PATTERN.test(stored)) return stored;
    const userId = Crypto.randomUUID();
    await SecureStore.setItemAsync(USER_ID_KEY, userId);
    return userId;
  })();
  userIdInFlight = pending;
  void pending.then(
    () => { if (userIdInFlight === pending) userIdInFlight = undefined; },
    () => { if (userIdInFlight === pending) userIdInFlight = undefined; },
  );
  return pending;
}

/** Keep validation aligned with the backend and native hy2/hysteria2 parser. */
export function normalizeClientKey(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > MAX_KEY_LENGTH) return null;
  const trimmed = raw.trim();
  const candidates = trimmed.matchAll(/\b(?:hy2|hysteria2):\/\/[^\s"'<>`]+/gi);
  for (const match of candidates) {
    let key = match[0];
    // Remove prose/Markdown punctuation, but don't alter an exact URI's fragment.
    if (key !== trimmed) key = key.replace(/[),.;]+$/u, "");
    if (/[\\\u0000-\u001f\u007f]/u.test(key) || /%(?![\da-f]{2})/i.test(key)) continue;
    try {
      const parsed = new URL(key);
      if (!/^(hy2|hysteria2):$/i.test(parsed.protocol) || !parsed.hostname || !parsed.username) continue;
      if (parsed.port && (!/^\d+$/u.test(parsed.port) || Number(parsed.port) < 1 || Number(parsed.port) > 65_535)) continue;
      if (parsed.pathname && parsed.pathname !== "/") continue;
      // Native entry points require a lowercase scheme; preserve credentials/query.
      return key.replace(/^(hy2|hysteria2):/i, (scheme) => scheme.toLowerCase());
    } catch { /* Try the next link in a provider response or pasted text. */ }
  }
  return null;
}

export async function readStoredClientRecord(): Promise<StoredClientKey | null> {
  const stored = await SecureStore.getItemAsync(CLIENT_KEY);
  if (!stored) return null;
  let candidate: unknown;
  try { candidate = JSON.parse(stored); } catch { candidate = stored; }
  if (typeof candidate === "string") {
    const key = normalizeClientKey(candidate);
    return key ? { key, origin: "imported" } : null;
  }
  if (!candidate || typeof candidate !== "object") return null;
  const record = candidate as Record<string, unknown>;
  const key = typeof record.key === "string" ? normalizeClientKey(record.key) : null;
  if (!key) return null;
  const origin = record.origin === "provisioned" ? "provisioned" : "imported";
  // Never infer the issuer from a URI hostname. Imported and legacy keys cannot
  // establish an account in any of the independent provider databases.
  const serverId = origin === "provisioned" && isServerId(record.serverId) ? record.serverId : undefined;
  return { key, origin, ...(serverId ? { serverId } : {}) };
}

export async function readStoredClientKey(): Promise<string | null> {
  return (await readStoredClientRecord())?.key ?? null;
}

export async function readStoredClientKeyOrigin(): Promise<ClientKeyOrigin> {
  // Legacy and missing/unknown records are never eligible for automatic rotation.
  return (await readStoredClientRecord())?.origin ?? "imported";
}

export async function storeClientKey(raw: string, origin: ClientKeyOrigin = "imported", serverId?: ClientServerId): Promise<string> {
  const key = normalizeClientKey(raw);
  if (!key) throw new Error("Некорректный ключ Hysteria2. Нужна ссылка hy2:// или hysteria2:// с авторизацией и адресом сервера.");
  if (origin !== "imported" && origin !== "provisioned") throw new Error("Неизвестный источник ключа.");
  if (serverId !== undefined && !isServerId(serverId)) throw new Error("Неизвестный сервер выдачи ключа.");
  if (origin === "imported") importRevision += 1;
  const record: StoredClientKey = { key, origin, ...(origin === "provisioned" && serverId ? { serverId } : {}) };
  // One secure-store write binds key, origin and issuer atomically across crashes.
  // Serialize writes so an import started during a provisioning write wins last.
  const write = keyWriteQueue.then(() => SecureStore.setItemAsync(CLIENT_KEY, JSON.stringify(record)));
  keyWriteQueue = write.catch(() => undefined);
  await write;
  return key;
}

async function requestClient(action: ProvisionAction): Promise<ProvisionedClient> {
  const startedAtImportRevision = importRevision;
  const base = getApiBaseUrl();
  if (!base && Platform.OS !== "web") {
    throw new Error("API CyberVPN не настроен в этой сборке. Требуется адрес backend (EXPO_PUBLIC_API_BASE_URL); подключение к интернету само по себе это не исправит.");
  }
  if (base) {
    try {
      const url = new URL(base);
      if (!/^https?:$/u.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error();
    } catch {
      throw new Error("Некорректный адрес API CyberVPN в настройках сборки.");
    }
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  // Race the complete request, including issuer/identity reads and response body.
  // Native fetch and SecureStore implementations may not settle on abort alone.
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      timedOut = true;
      reject(new Error("Сервер выдачи ключей не ответил за 35 секунд. Повторите запрос позже."));
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    const { userId, payload } = await Promise.race([
      (async () => {
        const userId = await getClientUserId();
        const stored = action === "recreate" ? await readStoredClientRecord() : null;
        if (controller.signal.aborted) throw new Error("Request expired");
        if (importRevision !== startedAtImportRevision) throw new Error("Ключ был импортирован во время запроса. Импортированный ключ сохранён.");
        // No issuer (including an imported key) means a manual request obtains a
        // NEW personal key with CREATE; it must never guess a recreate provider.
        const serverId = stored?.origin === "provisioned" ? stored.serverId : undefined;
        const requestAction = action === "recreate" && !serverId ? "create" : action;
        let response: ProvisioningResponse;
        try {
          response = await postClientKey(base, JSON.stringify({ action: requestAction, userId, ...(action === "recreate" && serverId ? { serverId } : {}) }), controller.signal);
        } catch {
          // Never surface arbitrary fetch exception details or credentials.
          throw new Error("Не удалось связаться с сервером выдачи ключей. Проверьте интернет и повторите запрос.");
        }
        const body: unknown = await response.json().catch(() => null);
        const data = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
        if (!response.ok) {
          if (response.status === 429 || response.status === 409) {
            const seconds = Number(response.headers.get("Retry-After"));
            const wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 60_000) : RETRY_COOLDOWN_MS;
            retryAfter.set(action, Date.now() + wait);
          }
          if (response.status === 503) throw new Error("Сервер выдачи ключей не настроен. Обратитесь в поддержку CyberVPN.");
          if (response.status === 429 || response.status === 409) throw new Error("Запрос ключа уже выполняется или был отправлен недавно. Повторите позже.");
          // A backend/proxy body is untrusted and can accidentally contain keys.
          throw new Error(`Не удалось получить ключ клиента (HTTP ${response.status}).`);
        }
        if (!data || typeof data.key !== "string" || !normalizeClientKey(data.key)) {
          throw new Error("Сервер вернул некорректный ключ Hysteria2. Сохранённый ключ не изменён.");
        }
        if (data.userId !== undefined && data.userId !== userId) throw new Error("Сервер вернул ключ другого клиента. Сохранённый ключ не изменён.");
        if (!isServerId(data.serverId) || (data.serverDomain !== undefined && data.serverDomain !== SERVER_DOMAINS[data.serverId])) {
          throw new Error("Сервер вернул неизвестный источник ключа. Сохранённый ключ не изменён.");
        }
        const payload: ProvisionedClient = {
          userId,
          key: data.key,
          serverId: data.serverId,
          ...(typeof data.serverDomain === "string" ? { serverDomain: data.serverDomain } : {}),
        };
        return { userId, payload };
      })(),
      deadline,
    ]);
    // The request has completed. SecureStore writes are serialized but cannot be
    // cancelled; commit only a winning response and never let a late one write.
    if (timeout !== undefined) clearTimeout(timeout);
    if (importRevision !== startedAtImportRevision) throw new Error("Ключ был импортирован во время запроса. Импортированный ключ сохранён.");
    const key = await storeClientKey(payload.key, "provisioned", payload.serverId);
    if (importRevision !== startedAtImportRevision) throw new Error("Ключ был импортирован во время запроса. Импортированный ключ сохранён.");
    return { ...payload, userId, key };
  } catch (error) {
    if (timedOut || error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
      throw new Error(timedOut ? "Сервер выдачи ключей не ответил за 35 секунд. Повторите запрос позже." : "Не удалось связаться с сервером выдачи ключей. Проверьте интернет и повторите запрос.");
    }
    throw error;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function provisionClient(action: ProvisionAction): Promise<ProvisionedClient> {
  if (action !== "create" && action !== "recreate") return Promise.reject(new Error("Неизвестное действие выдачи ключа."));
  if (provisionInFlight) {
    if (provisionInFlight.action === action) return provisionInFlight.promise;
    return Promise.reject(new Error("Другой запрос ключа уже выполняется. Дождитесь его завершения."));
  }
  const wait = (retryAfter.get(action) ?? 0) - Date.now();
  if (wait > 0) return Promise.reject(new Error(`Повторный запрос доступен через ${Math.ceil(wait / 1000)} сек.`));
  const pending = requestClient(action);
  provisionInFlight = { action, promise: pending };
  const finish = () => {
    if (provisionInFlight?.promise === pending) provisionInFlight = undefined;
    retryAfter.set(action, Math.max(retryAfter.get(action) ?? 0, Date.now() + RETRY_COOLDOWN_MS));
  };
  void pending.then(finish, finish);
  return pending;
}
