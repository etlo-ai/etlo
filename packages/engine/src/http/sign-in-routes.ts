import { signInId } from '../agent/sign-ins/manifest.ts'
import { route } from './route-table.ts'

export const signInRoutes = {
  ...route('GET /api/sign-ins', {
    permission: 'manage',
    handle: (engine, _params, _input, _request, principal) => engine.agentSetup(principal),
  }),
  ...route('POST /api/sign-ins/:id/download', {
    permission: 'manage',
    status: 202,
    handle: (engine, [id], _input, _request, principal) => engine.downloadSignIn(principal, signInId(id)),
  }),
  ...route('POST /api/sign-ins/:id/sign-in', {
    permission: 'manage',
    status: 202,
    handle: (engine, [id], _input, _request, principal) => engine.signIn(principal, signInId(id)),
  }),
  ...route('POST /api/sign-ins/:id/sign-in-with-plan', {
    permission: 'manage',
    status: 202,
    handle: (engine, [id], _input, _request, principal) => engine.signInWithPlan(principal, signInId(id)),
  }),
  ...route('POST /api/sign-ins/:id/cancel', {
    permission: 'manage',
    handle: (engine, [id], _input, _request, principal) => engine.cancelSignIn(principal, signInId(id)),
  }),
}
