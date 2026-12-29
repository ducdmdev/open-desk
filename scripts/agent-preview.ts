import { previewTriage } from '@desk/agent/preview.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { upperCaseTicketKey } from '@desk/domain/ticket-key.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { z } from 'zod';

const USAGE = 'usage: task agent:preview -- <ticket key> [new|regression|manual]';

const Args = z.tuple([z.string().nonempty(), z.enum(['new', 'regression', 'manual']).nullish()]);

async function main(): Promise<number> {
  const env = z.object({ DESK_DATABASE_URL: z.string().nonempty() }).safeParse(process.env);
  const args = Args.safeParse(process.argv.slice(2));
  if (!env.success || !args.success) {
    console.error(env.success ? USAGE : 'error: DESK_DATABASE_URL is required');
    return 2;
  }
  const [key, trigger] = args.data;
  const scope = createScope({ presets: [preset(deskDatabaseUrl, env.data.DESK_DATABASE_URL)] });
  try {
    const preview = await previewTriage(
      {
        db: await scope.resolve(deskDb),
        clock: await scope.resolve(dateUtility),
        ids: await scope.resolve(idUtility),
        redact: await scope.resolve(redactUtility),
        events: createTicketEvents({ onListenerError: () => undefined }),
      },
      upperCaseTicketKey(key),
      trigger ?? 'manual',
    );
    if (preview.status !== 'ok') {
      console.error(`error: ${preview.status}`);
      return 1;
    }
    if (preview.refusal !== null) console.error(`note: the desk would start no run now: ${preview.refusal}`);
    process.stdout.write(`${JSON.stringify(preview.request, null, 2)}\n`);
    return 0;
  } finally {
    await scope.dispose();
  }
}

process.exit(await main());
