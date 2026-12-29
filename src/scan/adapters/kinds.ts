import type { SourceAdapter } from '@desk/scan/adapters/adapter.ts';
import { collectorKind } from '@desk/scan/adapters/collector/adapter.ts';
import { httpKind } from '@desk/scan/adapters/http/adapter.ts';
import { otlpKind } from '@desk/scan/adapters/otlp/adapter.ts';
import { victoriaKind } from '@desk/scan/adapters/victoria/adapter.ts';

export const SOURCE_KINDS: readonly SourceAdapter[] = [victoriaKind(), collectorKind, httpKind, otlpKind];
