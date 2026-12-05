import type { VpnStatus } from "./vpn-native";
import { CLIENT_SERVER_ID } from "./server-selection";

export const RECONNECT_RECOVERY_DELAY_MS = 25_000;

/** Guard every async continuation; an explicit user operation always wins. */
export function sessionIsCurrent(expectedRevision: number, revision: number, expectedSession: string | undefined, actualSession: string | undefined): boolean {
  return expectedRevision === revision && !!expectedSession && expectedSession === actualSession;
}

export function canRecoverPersonalSession(status: VpnStatus, storedOrigin: "provisioned" | "imported"): boolean {
  return status.profileId === CLIENT_SERVER_ID && status.profileOrigin === "provisioned" && storedOrigin === "provisioned"
    && !!status.sessionId && status.hasUnderlyingInternet === true;
}

export function shouldRecoverFailedSession(status: VpnStatus, storedOrigin: "provisioned" | "imported", sustainedReconnectingMs: number): boolean {
  return canRecoverPersonalSession(status, storedOrigin)
    && (status.state === "error" || (status.state === "reconnecting" && sustainedReconnectingMs >= RECONNECT_RECOVERY_DELAY_MS));
}
