export type TrafficSample = { txBytes: number; rxBytes: number };

type LowSpeedMonitor = {
  previous?: TrafficSample;
  previousAt?: number;
  lastActivityAt?: number;
  lowSince?: number;
  fired: boolean;
};

export type LowSpeedDecision = {
  monitor: LowSpeedMonitor;
  active: boolean;
  incomingBytesPerSecond: number | null;
  shouldRecreate: boolean;
};

const DEFAULT_LIMIT_BPS = 50 * 1024;
const DEFAULT_LOW_DURATION_MS = 20_000;
const DEFAULT_INACTIVITY_MS = 3_000;

export function createLowSpeedMonitor(): LowSpeedMonitor {
  return { fired: false };
}

export function observeTraffic(
  monitor: LowSpeedMonitor,
  sample: TrafficSample,
  at: number,
  options: { limitBps?: number; lowDurationMs?: number; inactivityMs?: number } = {},
): LowSpeedDecision {
  const limitBps = options.limitBps ?? DEFAULT_LIMIT_BPS;
  const lowDurationMs = options.lowDurationMs ?? DEFAULT_LOW_DURATION_MS;
  const inactivityMs = options.inactivityMs ?? DEFAULT_INACTIVITY_MS;
  if (!monitor.previous || monitor.previousAt === undefined || at <= monitor.previousAt) {
    monitor.previous = sample;
    monitor.previousAt = at;
    return { monitor, active: false, incomingBytesPerSecond: null, shouldRecreate: false };
  }

  const elapsedMs = at - monitor.previousAt;
  const rxDelta = Math.max(0, sample.rxBytes - monitor.previous.rxBytes);
  const txDelta = Math.max(0, sample.txBytes - monitor.previous.txBytes);
  const incomingBytesPerSecond = rxDelta * 1000 / elapsedMs;
  if (rxDelta > 0 || txDelta > 0) monitor.lastActivityAt = at;
  const active = monitor.lastActivityAt !== undefined && at - monitor.lastActivityAt <= inactivityMs;

  if (!active || incomingBytesPerSecond >= limitBps) {
    monitor.lowSince = undefined;
  } else if (monitor.lowSince === undefined) {
    monitor.lowSince = at;
  }

  monitor.previous = sample;
  monitor.previousAt = at;
  const shouldRecreate = !monitor.fired && active && monitor.lowSince !== undefined && at - monitor.lowSince >= lowDurationMs;
  if (shouldRecreate) monitor.fired = true;
  return { monitor, active, incomingBytesPerSecond, shouldRecreate };
}
