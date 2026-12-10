import { z } from 'zod'
import { creatorKindOf, route } from './route-table.ts'

export const accessTokenRoutes = {
  ...route('GET /api/access-tokens', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.accessTokenList(principal),
  }),
  ...route('POST /api/access-tokens', {
    permission: 'read',
    input: z.object({ name: z.string().trim().min(1).max(100) }),
    status: 201,
    handle: async (engine, _params, { name }, _request, principal, context) =>
      engine.createAccessToken(principal, name, await creatorKindOf(context)),
  }),
  ...route('DELETE /api/access-tokens/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.revokeAccessToken(principal, id),
  }),
}
