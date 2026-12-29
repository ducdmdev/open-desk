export type VictoriaLimits = {
  logPageLimit: number;
  logMaxPages: number;
  logReplayMaxPages: number;
  traceLimit: number;
  traceMaxRequests: number;
  traceReplayMaxRequests: number;
  traceMinWindowMs: number;
};

export const DEFAULT_VICTORIA_LIMITS: VictoriaLimits = {
  logPageLimit: 1_000,
  logMaxPages: 5,
  logReplayMaxPages: 2,
  traceLimit: 200,
  traceMaxRequests: 12,
  traceReplayMaxRequests: 4,
  traceMinWindowMs: 1,
};
