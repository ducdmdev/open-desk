import { migrateDeskDatabase } from '@desk/database/migrate.ts';
import { z } from 'zod';

const { DESK_DATABASE_URL } = z.object({ DESK_DATABASE_URL: z.string().nonempty() }).parse(process.env);

await migrateDeskDatabase(DESK_DATABASE_URL);
console.log('desk migrations applied');
