import type { TokenPrincipal } from '@desk/domain/auth.ts';

export type AvailabilityInput<Telemetry> = {
  attachments?: { deps: { store: object | null } } | null | undefined;
  telemetry?: Telemetry | null | undefined;
};

export type ToolAvailability<Telemetry> = {
  admin: boolean;
  attachmentStorage: boolean;
  telemetry: Telemetry | null;
};

export function toolAvailability<Telemetry>(
  input: AvailabilityInput<Telemetry>,
  principal: Pick<TokenPrincipal, 'role'>,
): ToolAvailability<Telemetry> {
  return {
    admin: principal.role === 'admin',
    attachmentStorage: input.attachments?.deps.store != null,
    telemetry: input.telemetry ?? null,
  };
}
