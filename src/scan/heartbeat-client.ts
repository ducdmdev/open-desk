import { COLLECTOR_CONFIG_FIELDS, type CollectorConfigField, type Heartbeat } from '@desk/domain/collector.ts';
import type { PayloadProfile } from '@desk/domain/source-kinds.ts';
import type { CentralTransport } from '@desk/resources/central-transport.ts';
import { PRIVACY_PROFILES, type PrivacyProfile } from '@desk/utilities/redact.ts';
import { z } from 'zod';

export const HEARTBEAT_PATH = '/api/ingest/heartbeat';
const REFUSAL_STATUSES = [401, 403, 409];

const HeartbeatAnswerSchema = z.union([
  z.object({ ok: z.literal(true), privacy: z.enum(PRIVACY_PROFILES) }),
  z.object({ fields: z.array(z.enum(COLLECTOR_CONFIG_FIELDS)) }),
]);

export type HeartbeatIdentity = {
  errorSourceKey: string;
  collectorVersion: string;
  environmentTag: string;
  payload: PayloadProfile;
  intervalMs: number;
};

export type HeartbeatSource = Heartbeat['sources'][number];

export type HeartbeatResult =
  | { status: 'accepted'; privacy: PrivacyProfile }
  | { status: 'refused'; httpStatus: number; fields: CollectorConfigField[] }
  | { status: 'failed'; reason: string };

export type HeartbeatClient = { send(sources: readonly HeartbeatSource[]): Promise<HeartbeatResult> };

export function createHeartbeatClient(transport: CentralTransport, identity: HeartbeatIdentity): HeartbeatClient {
  return {
    send: async (sources) => {
      const result = await transport.post(HEARTBEAT_PATH, { ...identity, sources }, HeartbeatAnswerSchema);
      if (result.status === 'failed') return { status: 'failed', reason: result.reason };
      const { httpStatus, data } = result;
      if (httpStatus === 200) {
        return data !== null && 'ok' in data
          ? { status: 'accepted', privacy: data.privacy }
          : { status: 'failed', reason: 'invalid_response' };
      }
      if (REFUSAL_STATUSES.includes(httpStatus)) {
        const fields = data !== null && 'fields' in data ? data.fields : [];
        return { status: 'refused', httpStatus, fields };
      }
      return { status: 'failed', reason: `http_${httpStatus}` };
    },
  };
}
