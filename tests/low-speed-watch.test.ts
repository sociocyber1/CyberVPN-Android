import { describe, expect, it } from "vitest";
import { createLowSpeedMonitor, observeTraffic } from "../lib/low-speed-watch";

describe("active-transfer low-speed monitor", () => {
  it("does not trigger during idle time", () => {
    const monitor = createLowSpeedMonitor();
    observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, 0);
    for (let second = 1; second <= 40; second++) {
      const result = observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, second * 1000);
      expect(result.shouldRecreate).toBe(false);
      expect(result.active).toBe(false);
    }
  });

  it("triggers once after 20 continuous seconds under 50 KiB/s during active transfer", () => {
    const monitor = createLowSpeedMonitor();
    observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, 0);
    let decision = observeTraffic(monitor, { txBytes: 80_000, rxBytes: 10_000 }, 1000);
    expect(decision.shouldRecreate).toBe(false);
    for (let second = 2; second <= 20; second++) {
      decision = observeTraffic(monitor, { txBytes: 80_000 + (second - 1) * 80_000, rxBytes: 10_000 + (second - 1) * 10_000 }, second * 1000);
      expect(decision.shouldRecreate).toBe(false);
    }
    decision = observeTraffic(monitor, { txBytes: 1_680_000, rxBytes: 200_000 }, 21_000);
    expect(decision.shouldRecreate).toBe(true);
    expect(observeTraffic(monitor, { txBytes: 1_760_000, rxBytes: 210_000 }, 22_000).shouldRecreate).toBe(false);
  });

  it("resets the consecutive-low timer when incoming rate reaches the threshold", () => {
    const monitor = createLowSpeedMonitor();
    observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, 0);
    for (let second = 1; second <= 10; second++) {
      observeTraffic(monitor, { txBytes: second * 80_000, rxBytes: second * 10_000 }, second * 1000);
    }
    observeTraffic(monitor, { txBytes: 880_000, rxBytes: 151_200 }, 11_000); // 50 KiB/s: not low
    let decision = observeTraffic(monitor, { txBytes: 960_000, rxBytes: 161_200 }, 12_000);
    for (let second = 13; second <= 31; second++) {
      decision = observeTraffic(monitor, { txBytes: 960_000 + (second - 12) * 80_000, rxBytes: 161_200 + (second - 12) * 10_000 }, second * 1000);
      expect(decision.shouldRecreate).toBe(false);
    }
    decision = observeTraffic(monitor, { txBytes: 2_560_000, rxBytes: 361_200 }, 32_000);
    expect(decision.shouldRecreate).toBe(true);
  });

  it("does not let long idle gaps count toward the low-speed period", () => {
    const monitor = createLowSpeedMonitor();
    observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, 0);
    observeTraffic(monitor, { txBytes: 100, rxBytes: 0 }, 1000);
    observeTraffic(monitor, { txBytes: 100, rxBytes: 0 }, 6000);
    const decision = observeTraffic(monitor, { txBytes: 100, rxBytes: 0 }, 21_000);
    expect(decision.active).toBe(false);
    expect(decision.shouldRecreate).toBe(false);
  });
});
