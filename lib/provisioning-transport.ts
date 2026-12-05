import { Platform } from "react-native";
import { requestClientKeyNative } from "./vpn-native";
export type ProvisioningResponse = { status: number; ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> };
export async function postClientKey(base: string, body: string, signal: AbortSignal): Promise<ProvisioningResponse> {
  if (signal.aborted) throw new Error("Provisioning request cancelled");
  if (Platform.OS !== "android") return fetch(`${base.replace(/\/+$/u, "")}/api/vpn/client-key`, { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "error", signal });
  const response = await requestClientKeyNative(base, body);
  if (signal.aborted) throw new Error("Provisioning request cancelled");
  return {
    status: response.status, ok: response.status >= 200 && response.status < 300,
    headers: { get: (name) => name.toLowerCase() === "retry-after" ? response.retryAfter ?? null : null },
    json: async () => JSON.parse(response.body),
  };
}
