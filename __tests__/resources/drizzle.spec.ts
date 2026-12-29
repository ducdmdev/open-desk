import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase } from '@tests/foundation.ts';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';

test('the desk connects with JIT off: compiling a query takes longer than running it', async () => {
  const database = await createTestDatabase('empty');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const db = await scope.resolve(deskDb);

    const [row] = await db.execute(sql`select current_setting('jit') as jit`);

    expect(row?.jit).toBe('off');
  } finally {
    await scope.dispose();
    await database.dispose();
  }
});
