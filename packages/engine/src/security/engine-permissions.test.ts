import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { can, PermissionDenied, type Permission, type Principal } from '../auth/principal.ts'
import { Engine } from '../engine.ts'
import { admin, cleanup, member, openTestEngine, viewer } from '../testing/harness.ts'

afterEach(cleanup)

const ENGINE_SRC_DIR = resolve(import.meta.dir, '..')

const ENGINE_CLASS_FILES: Record<string, string> = {
  Engine: 'engine.ts',
  EngineProjectBase: 'engine-project.ts',
  EngineSyncBase: 'engine-sync.ts',
  EngineConnectorsBase: 'engine-connectors.ts',
  EngineAgentBase: 'engine-agent.ts',
}

const NON_PRINCIPAL_MEMBERS = new Set([
  'root',
  'turnChanges',
  'close',
  'reportHttpError',
  'on',
  'startScheduler',
  'startCatchUp',
  'catchUp',
  'refresh',
  'syncProgress',
  'answerMcp',
  'answerMcpServer',
])

const SELF_SCOPED_READ_MUTATIONS = new Set(['createAccessToken', 'revokeAccessToken'])

const MUTATING_METHOD_NAME =
  /^(?:save|delete|create|edit|remove|rename|update|replace|discard|set|add|publish|revoke|cancel|download|start|stop|resync|tick|undo|begin|end|open|inspect|test|repair|duplicate|move|reset|clear|purge|flush|retry|trigger)(?:[A-Z]|$)|^sync$/

const NON_PUBLIC_DECLARATION =
  /^\s+(?:private|protected)\s+(?:static\s+)?(?:async\s+)?(?:get\s+)?(\w+)\s*[<(]/gm

interface PublicMember {
  name: string
  owner: string
  isMethod: boolean
}

function declaredNonPublicByClass(): Map<string, Set<string>> {
  const byClass = new Map<string, Set<string>>()
  for (const [className, file] of Object.entries(ENGINE_CLASS_FILES)) {
    const names = new Set<string>()
    const source = readFileSync(resolve(ENGINE_SRC_DIR, file), 'utf8')
    for (const match of source.matchAll(NON_PUBLIC_DECLARATION)) {
      if (match[1]) names.add(match[1])
    }
    byClass.set(className, names)
  }
  return byClass
}

function publicEngineMembers(): { classes: string[]; members: PublicMember[] } {
  const nonPublicByClass = declaredNonPublicByClass()
  const classes: string[] = []
  const seen = new Set<string>()
  const members: PublicMember[] = []
  let proto: object | null = Engine.prototype
  while (proto !== null && proto !== Object.prototype) {
    const owner = proto.constructor.name
    const nonPublic = nonPublicByClass.get(owner)
    classes.push(owner)
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || seen.has(name) || nonPublic?.has(name)) continue
      seen.add(name)
      const descriptor = Object.getOwnPropertyDescriptor(proto, name)
      members.push({
        name,
        owner,
        isMethod: typeof descriptor?.value === 'function',
      })
    }
    proto = Object.getPrototypeOf(proto)
  }
  return { classes, members }
}

type ProbeOutcome =
  | { kind: 'denied'; permission: Permission; role: string }
  | { kind: 'unexpected'; detail: string }

async function probeMethod(engine: Engine, name: string, principal: unknown): Promise<ProbeOutcome> {
  const candidate = Reflect.get(engine, name)
  if (typeof candidate !== 'function') {
    return { kind: 'unexpected', detail: 'not a function' }
  }
  try {
    await Reflect.apply(candidate, engine, [principal, {}, {}, {}, {}])
    return { kind: 'unexpected', detail: 'succeeded without PermissionDenied' }
  } catch (error) {
    if (error instanceof PermissionDenied) {
      return { kind: 'denied', permission: error.permission, role: error.role }
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    return { kind: 'unexpected', detail: `threw ${detail}` }
  }
}

describe('Engine public method permission enforcement', () => {
  test('every class in Engine prototype chain and every non-principal allowlist entry is accounted for', () => {
    const { classes, members } = publicEngineMembers()
    expect(classes.toSorted()).toEqual(Object.keys(ENGINE_CLASS_FILES).toSorted())

    const publicNames = new Set(members.map((memberEntry) => memberEntry.name))
    const staleAllowlist = [...NON_PRINCIPAL_MEMBERS].filter((name) => !publicNames.has(name))
    expect(staleAllowlist).toEqual([])

    const unguardedNonMethods = members
      .filter((memberEntry) => !NON_PRINCIPAL_MEMBERS.has(memberEntry.name) && !memberEntry.isMethod)
      .map((memberEntry) => `${memberEntry.owner}.${memberEntry.name}`)
    expect(unguardedNonMethods).toEqual([])
  })

  test('every principal-taking public Engine method immediately enforces assertPermission and refuses lower roles', async () => {
    const engine = await openTestEngine()
    const { members } = publicEngineMembers()
    const guarded = members.filter((memberEntry) => !NON_PRINCIPAL_MEMBERS.has(memberEntry.name))
    expect(guarded.length).toBeGreaterThan(100)

    const unprivileged = { subject: { id: 'probe', name: 'Probe' }, role: 'none' }
    const unguarded: string[] = []
    const requiredByMethod = new Map<string, Permission>()

    for (const { name, owner } of guarded) {
      const outcome = await probeMethod(engine, name, unprivileged)
      if (outcome.kind !== 'denied') {
        unguarded.push(`${owner}.${name} (${outcome.detail})`)
        continue
      }
      requiredByMethod.set(name, outcome.permission)
    }
    expect(unguarded).toEqual([])

    const downgradedMutations = [...requiredByMethod.entries()]
      .filter(
        ([name, permission]) =>
          permission === 'read' && MUTATING_METHOD_NAME.test(name) && !SELF_SCOPED_READ_MUTATIONS.has(name),
      )
      .map(([name]) => name)
    expect(downgradedMutations).toEqual([])

    const roleActors: readonly Principal[] = [viewer, member, admin]
    const roleLeaks: string[] = []
    for (const [name, permission] of requiredByMethod) {
      for (const actor of roleActors) {
        if (can(actor.role, permission)) continue
        const outcome = await probeMethod(engine, name, actor)
        if (outcome.kind !== 'denied' || outcome.permission !== permission || outcome.role !== actor.role) {
          const detail =
            outcome.kind === 'denied' ? `denied for ${outcome.permission}/${outcome.role}` : outcome.detail
          roleLeaks.push(`${actor.role} -> ${name} expected ${permission} (${detail})`)
        }
      }
    }
    expect(roleLeaks).toEqual([])
  })
})
