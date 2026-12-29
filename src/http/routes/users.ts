import { type AuthDeps, inviteUser, listUsers, updateUser } from '@desk/domain/auth.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const UserPatchRequest = z
  .object({
    role: z.enum(['admin', 'member']).nullish(),
    disabled: z.boolean().nullish(),
    internalTeam: z.boolean().nullish(),
  })
  .strict()
  .refine((patch) => patch.role != null || patch.disabled != null || patch.internalTeam != null);

const UserInviteRequest = z
  .object({
    githubLogin: z.string().nonempty().max(39),
    role: z.enum(['admin', 'member']).nullish(),
    internalTeam: z.boolean().nullish(),
  })
  .strict();

export function usersRoutes(ports: AuthDeps): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    return c.json({ users: await listUsers(deps) });
  });
  routes.post('/', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, UserInviteRequest);
    if (!body.ok) return body.response;
    const result = await inviteUser(deps, {
      githubLogin: body.data.githubLogin,
      role: body.data.role ?? 'member',
      internalTeam: body.data.internalTeam ?? true,
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'invited':
        return c.json({ user: result.user, created: result.created }, result.created ? 201 : 200);
      case 'here':
        return c.json({ user: result.user, created: false, here: true }, 200);
      case 'already_invited':
        return c.json({ error: 'already_invited', user: result.user }, 409);
      case 'locked_out':
        return c.json({ error: 'user_locked_out', user: result.user }, 409);
      case 'invalid_login':
        return c.json({ error: 'invalid_login' }, 400);
      case 'login_taken':
        return c.json({ error: 'login_taken' }, 409);
      default:
        return result satisfies never;
    }
  });
  routes.patch('/:id', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, UserPatchRequest);
    if (!body.ok) return body.response;
    const result = await updateUser(deps, {
      userId: c.req.param('id'),
      patch: body.data,
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'updated':
        return c.json({ user: result.user });
      case 'not_found':
        return c.json({ error: 'user_not_found' }, 404);
      case 'collector_user':
        return c.json({ error: 'collector_user' }, 409);
      case 'last_admin':
        return c.json({ error: 'last_admin' }, 409);
      default:
        return result satisfies never;
    }
  });
  return routes;
}
