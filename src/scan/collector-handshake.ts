import type { HeartbeatResult } from '@desk/scan/heartbeat-client.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';

export const HANDSHAKE_MAX_FAILED_ATTEMPTS = 3;

export type HandshakeView =
  | { status: 'pending'; failedAttempts: number }
  | { status: 'accepted' }
  | { status: 'refused'; httpStatus: number };

export type Handshake = {
  view(): HandshakeView;
  privacy(): PrivacyProfile | undefined;
  isAccepted(): boolean;
  isHealthy(): boolean;
  record(result: HeartbeatResult): void;
  refuse(httpStatus: number): void;
};

export function createHandshake(log: LogUtility): Handshake {
  let state: HandshakeView = { status: 'pending', failedAttempts: 0 };
  let loggedRefusal: string | null = null;
  let privacy: PrivacyProfile | undefined;

  const refused = (result: Extract<HeartbeatResult, { status: 'refused' }>): void => {
    state = { status: 'refused', httpStatus: result.httpStatus };
    const mismatch = result.httpStatus === 409;
    const code = mismatch ? 'collector_config_mismatch' : 'collector_refused';
    if (code === loggedRefusal) return;
    loggedRefusal = code;
    log.error(
      mismatch
        ? 'desk collector configuration does not match its error source on the central desk'
        : 'desk central refused the collector',
      {
        'error.source': 'collector.heartbeat',
        code,
        httpStatus: result.httpStatus,
        ...(mismatch ? { fields: result.fields } : {}),
      },
    );
  };

  return {
    view: () => state,
    privacy: () => privacy,
    isAccepted: () => state.status === 'accepted',
    isHealthy: () =>
      state.status === 'accepted' ||
      (state.status === 'pending' && state.failedAttempts < HANDSHAKE_MAX_FAILED_ATTEMPTS),
    refuse: (httpStatus) => {
      state = { status: 'refused', httpStatus };
    },
    record: (result) => {
      switch (result.status) {
        case 'accepted':
          if (state.status !== 'accepted') log.info('desk collector is accepted by the central desk');
          if (privacy !== undefined && privacy !== result.privacy) {
            log.info('desk collector follows a new privacy profile', { from: privacy, to: result.privacy });
          }
          privacy = result.privacy;
          state = { status: 'accepted' };
          loggedRefusal = null;
          return;
        case 'refused':
          refused(result);
          return;
        case 'failed':
          if (state.status === 'pending') state = { status: 'pending', failedAttempts: state.failedAttempts + 1 };
          log.warn('desk collector heartbeat failed', { code: result.reason });
          return;
        default:
          result satisfies never;
      }
    },
  };
}
