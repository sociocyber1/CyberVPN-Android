import { requireNativeModule } from "expo-modules-core";

export type NativeVpnProfileOrigin = "provisioned" | "imported" | "feed";

export type NativeVpnState = {
  state: "disconnected" | "connecting" | "connected" | "reconnecting" | "disconnecting" | "error";
  error?: string;
  isRunning: boolean;
  hasUnderlyingInternet: boolean;
  profileId?: string;
  profileOrigin?: NativeVpnProfileOrigin;
  sessionId?: string;
};

export type NativeProvisionClientResponse = {
  status: number;
  body: string;
  retryAfter: string | null;
};

type CyberVpnNativeModule = {
  provisionClientRequest(backendBaseUrl: string, bodyJson: string): Promise<NativeProvisionClientResponse>;
  connect(configUri: string, bypassDomains: string[], dnsTransport: string, dnsServers: string[], profileId: string, profileOrigin: NativeVpnProfileOrigin, sessionId: string): Promise<NativeVpnState>;
  replaceConnection(configUri: string, bypassDomains: string[], dnsTransport: string, dnsServers: string[], profileId: string, profileOrigin: NativeVpnProfileOrigin, sessionId: string): Promise<NativeVpnState>;
  setBypassDomains(domains: string[]): Promise<NativeVpnState>;
  disconnect(): Promise<NativeVpnState>;
  getStatus(): NativeVpnState;
};

export default requireNativeModule<CyberVpnNativeModule>("CyberVpn");
