import type { DeskDb } from '@desk/database/schema.ts';
import { sql } from 'drizzle-orm';

export async function refuseEvents(db: DeskDb): Promise<() => Promise<void>> {
  await db.execute(
    sql.raw(`
      create function refuse_events() returns trigger language plpgsql as $$
      begin
        if new.message_redacted like '%poison%' then raise exception 'poison' using errcode = '22021'; end if;
        if new.message_redacted like '%duplicate key%' then raise exception 'twice' using errcode = '23514'; end if;
        if new.message_redacted like '%flaky%' then raise exception 'busy' using errcode = '40001'; end if;
        return new;
      end $$`),
  );
  await db.execute(
    sql.raw('create trigger refuse_events before insert on error_events for each row execute function refuse_events()'),
  );
  return async () => {
    await db.execute(sql.raw('drop trigger refuse_events on error_events'));
  };
}
