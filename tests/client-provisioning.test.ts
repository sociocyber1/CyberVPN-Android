import { describe, expect, it } from "vitest";
import { __testing } from "../server/_core/clientProvisioning";

describe("client provisioning response parsing", () => {
  it("finds a hy2 key nested in server JSON", () => {
    expect(__testing.findHysteriaUri({ data: { client: { uri: "hy2://secret@example.test:443?auth=x" } } }))
      .toBe("hy2://secret@example.test:443?auth=x");
  });

  it("finds a hysteria2 URI embedded in plain text", () => {
    expect(__testing.findHysteriaUri("Created: hysteria2://user@example.test:8443?auth=abc"))
      .toBe("hysteria2://user@example.test:8443?auth=abc");
  });

  it("rejects responses without a supported key", () => {
    expect(__testing.findHysteriaUri({ ok: true, message: "client created" })).toBeUndefined();
  });
});
