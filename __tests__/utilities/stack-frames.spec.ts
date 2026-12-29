import { PRIVACY_PROFILES, type RedactedFrame, type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

async function withRedact(run: (redact: RedactUtility) => void): Promise<void> {
  const scope = createScope({});
  try {
    run(await scope.resolve(redactUtility));
  } finally {
    void scope.dispose();
  }
}

type Trace = readonly [name: string, lines: readonly string[], frames: readonly RedactedFrame[]];

const own = (file: string, line: number, name: string | null): RedactedFrame => ({ file, line, function: name });

const foreign = (file: string, line: number, name: string | null): RedactedFrame => ({
  file,
  line,
  function: name,
  foreign: true,
});

const V8: readonly Trace[] = [
  [
    'a Node server in a container',
    [
      "TypeError: Cannot read properties of undefined (reading 'total')",
      '    at computeTotal (/app/src/basket/total.ts:42:17)',
      '    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)',
      '    at async checkout (/app/src/routes/checkout.ts:18:3)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    ],
    [own('src/basket/total.ts', 42, 'computeTotal'), own('src/routes/checkout.ts', 18, 'checkout')],
  ],
  [
    'a script run from a home folder on macOS',
    [
      'Error: connect ECONNREFUSED 127.0.0.1:5432',
      '    at Object.connect (/Users/jmiller/code/shop/services/orders/db.js:12:11)',
      '    at Module._compile (node:internal/modules/cjs/loader:1554:14)',
      '    at main (/Users/jmiller/code/shop/scripts/import.js:7:1)',
    ],
    [own('code/shop/services/orders/db.js', 12, 'Object.connect'), own('code/shop/scripts/import.js', 7, 'main')],
  ],
  [
    'a Windows machine',
    [
      'ReferenceError: total is not defined',
      '    at render (C:\\Users\\Hans Meier\\projects\\shop\\web\\src\\Basket.tsx:88:9)',
      '    at renderWithHooks (C:\\Users\\Hans Meier\\projects\\shop\\node_modules\\react-dom\\client.js:1:2)',
    ],
    [own('projects/shop/web/src/Basket.tsx', 88, 'render')],
  ],
  [
    'a bundled browser app served with source maps',
    [
      'Error: Request failed with status code 502',
      '    at sendOrder (webpack://shop/./src/api/orders.ts:31:13)',
      '    at onClick (https://shop.example.test/src/components/pay-button.tsx:14:5)',
      '    at https://shop.example.test/assets/index-4f9a.js:1:285',
    ],
    [own('src/api/orders.ts', 31, 'sendOrder'), own('src/components/pay-button.tsx', 14, 'onClick')],
  ],
  [
    'a Bun process that failed inside its dependencies',
    [
      'PostgresError: connection closed',
      '    at query (/usr/src/app/node_modules/postgres/src/connection.js:790:26)',
      '    at handle (bun:main:4:2)',
      '    at <anonymous> (<anonymous>)',
    ],
    [foreign('node_modules/postgres/src/connection.js', 790, 'query'), foreign('bun:main', 4, 'handle')],
  ],
];

const GECKO: readonly Trace[] = [
  [
    'Firefox on a development server',
    [
      'loadBasket@http://localhost:5173/src/features/basket/load.ts:27:11',
      'onMount@http://localhost:5173/src/routes/basket.tsx:9:3',
      'commitHookEffect@http://localhost:5173/node_modules/.vite/deps/react-dom.js:1:1',
    ],
    [own('src/features/basket/load.ts', 27, 'loadBasket'), own('src/routes/basket.tsx', 9, 'onMount')],
  ],
  [
    'Safari with a file URL under a user name',
    ['pay@file:///Users/erika/shop-app/www/js/pay.js:5:20', '@file:///Users/erika/shop-app/www/js/main.js:2:1'],
    [own('shop-app/www/js/pay.js', 5, 'pay'), own('shop-app/www/js/main.js', 2, null)],
  ],
  [
    'a minified production bundle',
    [
      't@https://shop.example.test/assets/index-4f9a.js:1:285',
      'n@https://shop.example.test/assets/vendor-9c1d22aa.js:1:9021',
    ],
    [],
  ],
];

const PYTHON: readonly Trace[] = [
  [
    'a Django view',
    [
      'Traceback (most recent call last):',
      '  File "/usr/local/lib/python3.12/site-packages/django/core/handlers/base.py", line 197, in _get_response',
      '    response = wrapped_callback(request, *callback_args, **callback_kwargs)',
      '  File "/app/shop/views/checkout.py", line 54, in post',
      '    total = basket.total()',
      '  File "/app/shop/models/basket.py", line 21, in total',
      '    return sum(line.price for line in self.lines)',
      "KeyError: 'price'",
    ],
    [own('shop/models/basket.py', 21, 'total'), own('shop/views/checkout.py', 54, 'post')],
  ],
  [
    'a worker started from a home folder',
    [
      'Traceback (most recent call last):',
      '  File "/home/anna/work/shop/worker/run.py", line 8, in <module>',
      '    main()',
      '  File "/home/anna/work/shop/worker/jobs.py", line 40, in main',
      '    raise ValueError("no jobs")',
      'ValueError: no jobs',
    ],
    [own('work/shop/worker/jobs.py', 40, 'main'), own('work/shop/worker/run.py', 8, '<module>')],
  ],
  [
    'a failure that never left the libraries',
    [
      'Traceback (most recent call last):',
      '  File "/usr/lib/python3/dist-packages/urllib3/connectionpool.py", line 700, in urlopen',
      '  File "/usr/lib/python3.12/http/client.py", line 1336, in request',
      'ConnectionRefusedError: [Errno 111] Connection refused',
    ],
    [
      foreign('lib/python3.12/http/client.py', 1336, 'request'),
      foreign('lib/python3/dist-packages/urllib3/connectionpool.py', 700, 'urlopen'),
    ],
  ],
];

const JVM: readonly Trace[] = [
  [
    'a Spring service',
    [
      'java.lang.NullPointerException: Cannot invoke "Order.getTotal()" because "order" is null',
      '\tat com.acme.shop.orders.OrderService.total(OrderService.java:48)',
      '\tat com.acme.shop.web.OrderController.show(OrderController.java:22)',
      '\tat org.springframework.web.method.support.InvocableHandlerMethod.invoke(InvocableHandlerMethod.java:255)',
      '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
    ],
    [
      own('com/acme/shop/orders/OrderService.java', 48, 'OrderService.total'),
      own('com/acme/shop/web/OrderController.java', 22, 'OrderController.show'),
    ],
  ],
  [
    'a Kotlin coroutine',
    [
      'kotlinx.coroutines.JobCancellationException: Job was cancelled',
      '\tat com.acme.shop.sync.StockSync$run$1.invokeSuspend(StockSync.kt:31)',
      '\tat kotlin.coroutines.jvm.internal.BaseContinuationImpl.resumeWith(ContinuationImpl.kt:33)',
      '\tat com.acme.shop.MainKt.main(Main.kt:7)',
    ],
    [
      own('com/acme/shop/sync/StockSync.kt', 31, 'StockSync$run$1.invokeSuspend'),
      own('com/acme/shop/Main.kt', 7, 'MainKt.main'),
    ],
  ],
  [
    'a failure inside the JDK and a driver',
    [
      'org.postgresql.util.PSQLException: Connection refused',
      '\tat org.postgresql.core.v3.ConnectionFactoryImpl.openConnectionImpl(ConnectionFactoryImpl.java:342)',
      '\tat java.sql/java.sql.DriverManager.getConnection(DriverManager.java:681)',
      '\t... 12 more',
    ],
    [
      foreign('org/postgresql/core/v3/ConnectionFactoryImpl.java', 342, 'ConnectionFactoryImpl.openConnectionImpl'),
      foreign('java/sql/DriverManager.java', 681, 'DriverManager.getConnection'),
    ],
  ],
];

const GO: readonly Trace[] = [
  [
    'a panic in an HTTP handler',
    [
      'panic: runtime error: invalid memory address or nil pointer dereference',
      'goroutine 34 [running]:',
      'github.com/acme/shop/internal/orders.(*Service).Total(0x0, 0x1)',
      '\t/go/src/github.com/acme/shop/internal/orders/service.go:58 +0x1d',
      'net/http.HandlerFunc.ServeHTTP(0x0, 0x0, 0x0)',
      '\t/usr/local/go/src/net/http/server.go:2220 +0x29',
      'main.main()',
      '\t/go/src/github.com/acme/shop/cmd/api/main.go:21 +0x85',
    ],
    [own('internal/orders/service.go', 58, 'orders.Service.Total'), own('cmd/api/main.go', 21, 'main.main')],
  ],
  [
    'a build from a home folder',
    [
      'goroutine 1 [running]:',
      'main.load(...)',
      '\t/home/peter/shop/loader.go:14',
      'github.com/jackc/pgx/v5.Connect({0x0, 0x0})',
      '\t/home/peter/go/pkg/mod/github.com/jackc/pgx/v5@v5.7.1/conn.go:140 +0x64',
      'main.main()',
      '\t/home/peter/shop/main.go:9 +0x17',
    ],
    [own('shop/loader.go', 14, 'main.load'), own('shop/main.go', 9, 'main.main')],
  ],
  [
    'a crash that shows only the runtime',
    [
      'fatal error: all goroutines are asleep - deadlock!',
      'goroutine 1 [chan receive]:',
      'runtime.gopark(0x0, 0x0, 0x0)',
      '\t/usr/local/go/src/runtime/proc.go:402 +0xce',
      'sync.(*WaitGroup).Wait(0x0)',
      '\t/usr/local/go/src/sync/waitgroup.go:116 +0x48',
    ],
    [
      foreign('go/src/runtime/proc.go', 402, 'runtime.gopark'),
      foreign('go/src/sync/waitgroup.go', 116, 'sync.WaitGroup.Wait'),
    ],
  ],
];

const DOTNET: readonly Trace[] = [
  [
    'an ASP.NET controller built under a user name',
    [
      'System.InvalidOperationException: Sequence contains no elements',
      '   at System.Linq.ThrowHelper.ThrowNoElementsException()',
      '   at Acme.Shop.Orders.OrderService.Latest() in C:\\Users\\Erika\\source\\Shop\\Orders\\OrderService.cs:line 37',
      '   at Acme.Shop.Web.OrdersController.Get(Int32 id) in /home/runner/work/shop/shop/src/Web/OrdersController.cs:line 19',
      '   at Microsoft.AspNetCore.Mvc.Infrastructure.ActionMethodExecutor.Execute(Object controller)',
    ],
    [
      own('source/Shop/Orders/OrderService.cs', 37, 'OrderService.Latest'),
      own('src/Web/OrdersController.cs', 19, 'OrdersController.Get'),
    ],
  ],
  [
    'a release build without debug symbols',
    [
      'System.NullReferenceException: Object reference not set to an instance of an object.',
      '   at Acme.Shop.Basket.BasketService.<TotalAsync>d__4.MoveNext()',
      '--- End of stack trace from previous location ---',
      '   at Acme.Shop.Web.BasketController.Index()',
    ],
    [
      { file: 'Acme/Shop/Basket/BasketService.cs', line: null, function: 'BasketService.TotalAsync' },
      { file: 'Acme/Shop/Web/BasketController.cs', line: null, function: 'BasketController.Index' },
    ],
  ],
  [
    'a failure inside the database driver',
    [
      'Npgsql.NpgsqlException: Failed to connect to 10.0.0.12:5432',
      '   at Npgsql.Internal.NpgsqlConnector.Connect(NpgsqlTimeout timeout)',
      '   at System.Net.Sockets.Socket.Connect(EndPoint remoteEP)',
    ],
    [
      { file: 'Npgsql/Internal/NpgsqlConnector.cs', line: null, function: 'NpgsqlConnector.Connect', foreign: true },
      { file: 'System/Net/Sockets/Socket.cs', line: null, function: 'Socket.Connect', foreign: true },
    ],
  ],
];

const USER_NAMES = ['jmiller', 'Hans Meier', 'erika', 'Erika', 'anna', 'peter'];

const LANGUAGES: readonly (readonly [string, readonly Trace[]])[] = [
  ['V8', V8],
  ['Gecko', GECKO],
  ['Python', PYTHON],
  ['Java and Kotlin', JVM],
  ['Go', GO],
  ['.NET', DOTNET],
];

describe.each(LANGUAGES)('%s stack traces', (_language, traces) => {
  test.concurrent('are tried with at least three examples', () => {
    expect(traces.length).toBeGreaterThanOrEqual(3);
  });

  test.concurrent.each(traces)('keeps the right frames of %s', async (_name, lines, frames) => {
    await withRedact((redact) => {
      for (const profile of PRIVACY_PROFILES) {
        const found = redact.forProfile(profile).extractFrames(lines.join('\n'));

        expect(found, profile).toEqual(frames);
        expect(redact.forProfile(profile).filterFrames(found), profile).toEqual(frames);
      }
    });
  });
});

describe('user names in stack traces', () => {
  test.concurrent('never stay in a path', async () => {
    await withRedact((redact) => {
      const paths = LANGUAGES.flatMap(([, traces]) => traces).flatMap(([, lines]) =>
        redact
          .forProfile('off')
          .extractFrames(lines.join('\n'))
          .map((frame) => frame.file),
      );

      expect(paths.filter((path) => USER_NAMES.some((name) => path.split('/').includes(name)))).toEqual([]);
    });
  });
});
