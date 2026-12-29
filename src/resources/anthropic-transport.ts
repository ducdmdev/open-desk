import Anthropic from '@anthropic-ai/sdk';
import { deskConfig } from '@desk/config.ts';
import { atom, tags } from '@pumped-fn/lite';

const REQUEST_TIMEOUT_MS = 600_000;
const MAX_RETRIES = 2;

export type AnthropicTransport = Anthropic;

export const anthropicTransport = atom({
  deps: { config: tags.required(deskConfig) },
  factory: (_ctx, { config }): AnthropicTransport | null =>
    config.agent === null
      ? null
      : new Anthropic({
          apiKey: config.agent.apiKey,
          authToken: null,
          maxRetries: MAX_RETRIES,
          timeout: REQUEST_TIMEOUT_MS,
        }),
});
