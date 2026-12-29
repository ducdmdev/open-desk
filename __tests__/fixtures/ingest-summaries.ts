export const DESK_SUMMARIES: readonly string[] = [
  'Created by ingest from a log error in shop-backend on production.',
  'Created by ingest from a span error in shop-backend on dev.',
  'Created by ingest from an error that shop-api sent over HTTP push on production.',
  'Created by ingest from a log error in unknown on e2e-1.',
  'Created by ingest from a span error in acme.shop/checkout_1:web on dev:2.',
];

export const WRITTEN_SUMMARIES: readonly string[] = [
  'Created by ingest from a log error in shop-backend on production. Guests see it too.',
  'Guests see it. Created by ingest from a log error in shop-backend on production.',
  'Created by ingest from a log error in the checkout service on production.',
  'Created by ingest from a log error in shop-backend on production',
  'Created by ingest from a log error in shop-backend on production. ',
  'created by ingest from a log error in shop-backend on production.',
  'Created by ingest from a log error in shop-backend on production.\nIt fails for guests.',
  'Created by ingest from a log error in shop-backend on production.\nBroken.',
  'Created by ingest from an error log of shop-backend on production.',
];
