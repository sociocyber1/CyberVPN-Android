import { describe, expect, it } from "vitest";
import { canRecoverPersonalSession, sessionIsCurrent, shouldRecoverFailedSession } from "../lib/vpn-session";
import { CLIENT_SERVER_ID } from "../lib/server-selection";
import type { VpnStatus } from "../lib/vpn-native";
const status: VpnStatus = { state: "reconnecting", profileId: CLIENT_SERVER_ID, profileOrigin: "provisioned", sessionId: "session-a", hasUnderlyingInternet: true };
describe("personal session recovery", () => {
  it("rejects stale recreation after disconnect, new connection or import", () => {
    expect(sessionIsCurrent(1, 2, "a", "a")).toBe(false);
    expect(sessionIsCurrent(1, 1, "a", "b")).toBe(false);
    expect(sessionIsCurrent(1, 1, undefined, undefined)).toBe(false);
    expect(sessionIsCurrent(1, 1, "a", "a")).toBe(true);
  });
  it("recovers sustained failed dial, not transient reconnect", () => {
    expect(shouldRecoverFailedSession(status, "provisioned", 24_999)).toBe(false);
    expect(shouldRecoverFailedSession(status, "provisioned", 25_000)).toBe(true);
    expect(shouldRecoverFailedSession({ ...status, state: "error" }, "provisioned", 0)).toBe(true);
  });
  it("never rotates absent physical connectivity, imported keys or a feed session", () => {
    expect(canRecoverPersonalSession({ ...status, hasUnderlyingInternet: false }, "provisioned")).toBe(false);
    expect(canRecoverPersonalSession(status, "imported")).toBe(false);
    expect(canRecoverPersonalSession({ ...status, profileOrigin: "imported" }, "provisioned")).toBe(false);
    expect(canRecoverPersonalSession({ ...status, profileId: "public" }, "provisioned")).toBe(false);
    expect(canRecoverPersonalSession({ ...status, sessionId: undefined }, "provisioned")).toBe(false);
  });
});
