import type { DeskDb } from '@desk/database/schema.ts';
import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { lessonStats } from '@desk/domain/lessons.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const StatsQuery = z.object({ months: z.coerce.number().int().min(1).max(36).nullish() });

export function lessonsRoutes(ports: { db: DeskDb }) {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/stats', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const parsed = StatsQuery.safeParse({ months: c.req.query('months') });
    if (!parsed.success) return c.json({ error: 'invalid_query' }, 400);
    return c.json(await lessonStats(deps.db, deps.access, { months: parsed.data.months ?? 12 }));
  });

  return routes;
}
