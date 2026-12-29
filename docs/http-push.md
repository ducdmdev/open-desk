# HTTP push

Any program reports an error with one HTTP request. The desk treats it like an error from every other source: privacy
profile, fingerprint, ignore rules, tickets and AI agent.

## Set it up

1. Open **Settings**, your project, **Error sources**. Choose **Add error source**, then **My program can send an HTTP
   request**, then **Add error source**. Name and environment are filled in; the environment is `production`.
2. The desk shows the token of the source once, inside lines ready to paste: `curl`, JavaScript or Python. Copy it now;
   the desk keeps only a hash. Then choose **I have stored it**.
3. Run the lines. The panel says **The first error arrived** and links the ticket. **Send test error** does the same
   without your program: it makes a real ticket, marked as a test by its text.

The same over REST, with the personal token of an admin:

<!-- example: push-create -->
```sh
curl -sS -X POST "$DESK_URL/api/projects/SHOP/error-sources" \
  -H "Authorization: Bearer $DESK_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"key":"shop-worker","displayName":"Shop worker","kind":"http","environment":"production","settings":{}}'
```

The answer holds `issued.token` and `issued.curl`. They are not shown again.

The examples below read two variables:

<!-- example: push-variables -->
```sh
export DESK_URL='https://desk.example.com'
export DESK_SOURCE_TOKEN='dsp_...'
```

## Tokens

A source token can do one thing: report errors into its own source. It opens no other route.

- A token does not end by itself. **Make token** offers 30 days, 90 days, 1 year, or until you revoke it; the desk warns
  from 14 days before the end.
- Two tokens can be valid at once. To change one without a gap, choose **Make token** on the page of the source, put the
  new one into your program, then **Revoke** the old one.
- **Make token** replaces a token that no program ever used.
- Deleting the source, or changing its kind, ends its tokens.

Over REST: `POST /api/projects/<PROJECT>/error-sources/<source>/tokens` with `{}` or `{"expiresAt":"<ISO time>"}`, and
`DELETE …/tokens/<id>`. A third valid token is refused (`409 too_many_source_tokens`).

## The request

`POST /api/ingest/errors` with `Authorization: Bearer <source token>` and a JSON body: one error, or
`{"errors":[…]}` with 1 to 100.

| Field | Rule |
| --- | --- |
| `message` | Required. Not blank, at most 16,000 characters. |
| `type` | Exception class, at most 200: letters, digits, `_ $ . : < > -`, no spaces. |
| `code` | Error code, at most 120: letters, digits, `_ . : -`, starting with a letter or digit. |
| `operation` | Route, job or function, at most 300. |
| `service` | At most 120: letters, digits, `_ . : / -`. Without it, the key of the source. |
| `environment` | At most 64: letters, digits, `_ . : -`, starting with a letter or digit. Without it, the source's. |
| `level` | `error` (default) or `fatal`. `warning`, `warn`, `notice`, `info`, `information`, `debug` and `trace` are counted as ignored. Other words are refused. |
| `occurredAt` | ISO 8601 with offset, such as `2026-12-23T10:15:00+01:00`. Without it, now. From 7 days back to 5 minutes ahead. |
| `version` | Version of your program, at most 120: letters, digits, `_ . : / -`. |
| `traceId`, `spanId` | 8 to 32 hexadecimal characters. |
| `stacktrace` | Text, at most 32,000 characters. JavaScript, Python, Java, Kotlin, Go and .NET traces give [frames](otlp.md#stack-frames) on the ticket. |
| `id` | At most 200. The same `id` from the same source is counted once. |

An unknown field is refused by name, so you notice a typo. `null` is the same as leaving a field out. A character the
desk cannot store (NUL, half a surrogate pair) becomes `U+FFFD`, or is left out where it splits a secret.

Counting. Without `id`, each request is one more occurrence. With `id`, the same `id` from the same source counts
once, so you can send a request again after a timeout and nothing counts twice. Make the `id` new for each failure and
keep it only when you send that same report again. An `id` that every run shares, such as `nightly-backup`, counts the
first failure and no later one.

Environment. When it is the key of a release environment of the project, an error seen there after a fix opens the
ticket again.

## Answers

A request that was read is answered `202`:

```json
{ "accepted": 1, "duplicates": 0, "ignored": 0, "rejected": [] }
```

The answer holds nothing from the desk: a source token can only write. In a list, good entries are stored and the
others are named with their position, counted from 0:

```json
{ "accepted": 1, "duplicates": 0, "ignored": 1,
  "ignoredReasons": [{ "index": 1, "reason": "level" }],
  "rejected": [{ "index": 2, "issues": [{ "field": "stackTrace", "reason": "unknown field" }] }] }
```

`202` does not say that something was stored: check `accepted` and `duplicates`. `ignored` counts what the desk read
and does not keep, and `ignoredReasons`, there only then, says why: `level` (a level below `error`) or `ignore_rule`
(an [ignore rule](troubleshooting.md#no-ticket-comes) of the project; the answer does not say which). An entry with
`"reason": "cannot_be_stored"` can never be taken: do not send it again.

| Status | `error` | Meaning |
| --- | --- | --- |
| `202` | | Read. See the counts. |
| `400` | `invalid_json`, `invalid_request` | Not JSON, or the error breaks a rule; `issues` names field and reason. |
| `401` | `unauthenticated`, `invalid_token` | No token, or one that is unknown, revoked or ended. |
| `403` | `origin_not_allowed` | A web page whose origin the source does not list. |
| `403` | `error_source_disabled` | The source is switched off. |
| `409` | `error_source_broken` | The settings of the source do not fit. |
| `413` | `payload_too_large` | The body is over 1 MB. |
| `429` | `rate_limited` | Too many requests or errors this minute. `Retry-After` says when. Nothing was stored. |
| `429` | `too_many_new_errors` | The limit of new tickets. See [limits](#limits). |
| `503` | `not_stored` | Some were not stored for now. `failed` holds their positions: send those again. |

## Limits

Each source has limits:

| What | Limit |
| --- | --- |
| Body | 1 MB |
| Errors in one request | 100 |
| Requests | 600 a minute |
| Errors | 6,000 a minute |
| New tickets | 60 an hour |

At the limit of new tickets, errors that match a ticket still count. New kinds of error are not stored. The answer is
`429` with `Retry-After`, the counts of what was stored and the positions of what was not:

```json
{ "error": "too_many_new_errors", "accepted": 60, "duplicates": 0, "ignored": 0, "rejected": [], "limited": [60, 61] }
```

Send the `limited` ones again later. **Error sources** says **60 new tickets in 1 hour** on the source.

## Errors from browsers

A source takes requests from web pages only when their address stands under its **Web pages that may send**, for example
`https://shop.example.com, http://localhost:5173`. An origin is scheme, host and port, without a path. Requests from
programs and `curl` need no entry.

A token in a web page is public: anyone can read it and send errors with it. It can only report errors, and the limits
above apply. Give browsers a source of their own.

## Examples

A program that only prints the answer, or drops it, does not notice that nothing is stored. The shell, Node and Python
examples say so when it happens.

### curl

One error:

<!-- example: push-curl-one -->
```sh
curl -sS -X POST "$DESK_URL/api/ingest/errors" \
  -H "Authorization: Bearer $DESK_SOURCE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Basket total failed","type":"BasketError","operation":"checkout.total","id":"order-4711-total"}'
```

A list:

<!-- example: push-curl-list -->
```sh
curl -sS -X POST "$DESK_URL/api/ingest/errors" \
  -H "Authorization: Bearer $DESK_SOURCE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"errors":[{"message":"Card was declined","code":"card.declined","operation":"POST /pay"},{"message":"Retrying the mail","level":"warning"}]}'
```

### Shell script

A script that reports its own failure, with what the failed command printed. `jq` builds the JSON, so quotes and line
breaks in that output cannot break it. It needs `curl` and `jq`. Save as `backup.sh`:

<!-- example: push-shell -->
```sh
#!/bin/sh
set -eu

report() {
  body=$(jq -n --arg message "$1" --arg id "$2" \
    '{message: $message[-16000:], type: "BackupFailed", operation: "nightly.backup", service: "backup", id: $id}')
  answer=$(printf '%s' "$body" | curl -sS --max-time 10 -X POST "$DESK_URL/api/ingest/errors" \
    -H "Authorization: Bearer $DESK_SOURCE_TOKEN" -H 'Content-Type: application/json' --data-binary @-) ||
    answer='no answer'
  printf '%s' "$answer" | jq -e '.accepted + .duplicates > 0' >/dev/null 2>&1 ||
    echo "the desk did not store the report: $answer" >&2
}

failure="backup-$(date +%Y%m%dT%H%M%S)-$$"
if ! output=$(tar -czf backup.tar.gz "${BACKUP_FROM:-data}" 2>&1); then
  report "${output:-tar failed and printed nothing}" "$failure"
  exit 1
fi
```

### Node

Node 18 or newer. Save as `report.mjs`:

<!-- example: push-node -->
```js
import { randomUUID } from 'node:crypto';

export async function reportError(error, operation) {
  const response = await fetch(new URL('/api/ingest/errors', process.env.DESK_URL), {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DESK_SOURCE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: (error.message || String(error)).slice(0, 16000),
      type: error.constructor?.name,
      stacktrace: error.stack?.slice(0, 32000),
      operation,
      id: randomUUID(),
    }),
    signal: AbortSignal.timeout(5000),
  });
  const answer = await response.json();
  if (!(answer.accepted + answer.duplicates > 0)) {
    console.error('the desk stored nothing:', response.status, JSON.stringify(answer));
  }
  return answer;
}

try {
  JSON.parse('{');
} catch (error) {
  console.log(await reportError(error, 'basket.read'));
}
```

### Python

Python 3.10 or newer, no packages. Save as `report.py`:

<!-- example: push-python -->
```python
import json
import os
import sys
import traceback
import urllib.request
import uuid


def report_error(error, operation=None):
    body = {
        "message": (str(error) or type(error).__name__)[:16000],
        "type": type(error).__name__,
        "stacktrace": "".join(traceback.format_exception(error))[-32000:],
        "operation": operation,
        "id": str(uuid.uuid4()),
    }
    request = urllib.request.Request(
        os.environ["DESK_URL"].rstrip("/") + "/api/ingest/errors",
        data=json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["DESK_SOURCE_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        answer = json.load(response)
    if answer["accepted"] + answer["duplicates"] == 0:
        print("the desk stored nothing:", answer, file=sys.stderr)
    return answer


try:
    {"name": "basket"}["price"]
except KeyError as error:
    print(report_error(error, "basket.total"))
```

### Browser

Add the page's origin to **Web pages that may send**. Replace the address and the token.

<!-- example: push-browser -->
```html
<!doctype html>
<meta charset="utf-8">
<title>Shop</title>
<script>
  const DESK_URL = 'https://desk.example.com';
  const DESK_SOURCE_TOKEN = 'dsp_...';
  let reported = 0;

  function reportError(error) {
    if (reported >= 10) return;
    reported += 1;
    fetch(`${DESK_URL}/api/ingest/errors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${DESK_SOURCE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: (error?.message || String(error)).slice(0, 16000),
        type: error instanceof Error ? error.constructor.name : undefined,
        stacktrace: error?.stack?.slice(0, 32000),
        operation: location.pathname.slice(0, 300),
      }),
      keepalive: true,
    })
      .then(async (response) => {
        const answer = await response.json();
        if (!(answer.accepted > 0)) console.warn('the desk stored nothing:', response.status, answer);
      })
      .catch((reason) => console.warn('the desk was not reached:', reason));
  }

  addEventListener('error', (event) => reportError(event.error ?? event.message));
  addEventListener('unhandledrejection', (event) => reportError(event.reason));
</script>
<button onclick="JSON.parse('{')">Break something</button>
```
