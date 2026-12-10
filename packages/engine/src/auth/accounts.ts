import { Database } from 'bun:sqlite'
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs'
import type { APIError } from 'better-auth/api'
import {
  type AccountCaller,
  type AccountProfile,
  type ChangePasswordInput,
  changeAccountPassword,
  readAccountProfile,
  revokeAccountSessions,
  updateAccountProfile,
} from './account-self.ts'
import type { Auth } from './better-auth.ts'
import { FastSessionVerifier } from './fast-session.ts'
import {
  type Authenticator,
  NotAMember,
  type Principal,
  type SessionUse,
  tokenAuthenticator,
} from './principal.ts'
import type { Logger } from '../shared/log.ts'
import { type Adapter, Members, membershipOf, roleOf } from './members.ts'
import { migrateAuthDatabase } from './migrations.ts'
import { CLIENT_IP_HEADER, ownOrigins } from './request-origins.ts'

export interface AccountsOptions {
  path: string
  secret: string
  secureCookies?: boolean
  origins?: string[]
  rateLimit?: boolean
  passwordHashing?: PasswordHashing
  log: Logger
}

export interface PasswordHashing {
  hash(password: string): Promise<string>
  verify(input: { hash: string; password: string }): Promise<boolean>
}

export interface SetupInput {
  name: string
  email: string
  password: string
}

interface SetupCaller {
  principal: Principal | null
  request: Request
}

const ORGANIZATION = { name: 'Workspace', slug: 'workspace' }

export class Accounts {
  readonly authenticator: Authenticator
  readonly secureCookies: boolean

  private readonly fastSession: FastSessionVerifier
  private setupSecret: string | undefined
  private settingUp: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly auth: Auth,
    private readonly apiError: typeof APIError,
    private readonly adapter: () => Promise<Adapter>,
    private readonly db: Database,
    readonly members: Members,
    private readonly origins: string[],
    private readonly log: Logger,
    options: AccountsOptions,
  ) {
    this.authenticator = { authenticate: (request, use) => this.authenticate(request, use) }
    this.secureCookies = options.secureCookies ?? true
    this.fastSession = new FastSessionVerifier(db, options.secret, this.secureCookies)
  }

  static async open(options: AccountsOptions) {
    ownerOnly(options.path)
    const db = new Database(options.path, { create: true, strict: true })
    db.exec('pragma journal_mode = wal')
    const applied = migrateAuthDatabase(db)
    for (const name of applied) options.log.info(`applied auth migration ${name}`)
    const origins = (options.origins ?? []).map(originOf)
    const betterAuth = await import('./better-auth.ts')
    let auth: Auth | undefined
    const adapter = async () => {
      if (!auth) throw new Error('Better Auth is still starting')
      return betterAuth.adapterOf(auth)
    }
    const members = new Members(adapter)
    auth = betterAuth.buildAuth({
      ...options,
      database: db,
      origins,
      adapter,
      onJoin: () => members.announce(),
    })
    const accounts = new Accounts(
      auth,
      betterAuth.APIError,
      adapter,
      db,
      members,
      origins,
      options.log,
      options,
    )
    if (await accounts.needsSetup()) accounts.setupSecret = crypto.randomUUID()
    return accounts
  }

  errorStatus(error: unknown) {
    return error instanceof this.apiError ? error.statusCode : undefined
  }

  handle(request: Request, client: string | undefined) {
    const headers = new Headers(request.headers)
    headers.delete(CLIENT_IP_HEADER)
    if (client) headers.set(CLIENT_IP_HEADER, client)
    return this.auth.handler(new Request(request, { headers }))
  }

  get setupToken() {
    return this.setupSecret
  }

  private hasOwner = false

  async needsSetup() {
    if (this.hasOwner) return false
    const adapter = await this.adapter()
    const owners = await adapter.count({ model: 'member', where: [{ field: 'role', value: 'owner' }] })
    if (owners > 0) this.hasOwner = true
    return owners === 0
  }

  async setup(input: SetupInput, caller: SetupCaller) {
    if (!(await this.needsSetup())) throw new SetupClosed()
    const allowed = caller.principal?.role === 'owner' || (await this.presentsSetupToken(caller.request))
    if (!allowed) throw new SetupRefused()
    const run = this.settingUp.catch(() => undefined).then(() => this.createOwner(input))
    this.settingUp = run
    return run
  }

  private async presentsSetupToken(request: Request) {
    if (!this.setupSecret) return false
    const guard = tokenAuthenticator(this.setupSecret, { id: 'setup', name: 'Setup' })
    const principal = await guard.authenticate(request, 'activity')
    return principal !== null
  }

  private async createOwner(input: SetupInput) {
    if (!(await this.needsSetup())) throw new SetupClosed()
    const { headers, response } = await this.auth.api.signUpEmail({ body: input, returnHeaders: true })
    // better-auth: the token is null only when sign-up doesn't sign in (required email verification, or autoSignIn off).
    if (!response.token) {
      throw new Error('Setup created the account but no session; sign in with the password instead')
    }
    const session = new Headers({ authorization: `Bearer ${response.token}` })
    await this.auth.api.createOrganization({ body: ORGANIZATION, headers: session })
    this.setupSecret = undefined
    this.log.info(`setup done: ${input.email} owns this engine; sign-up is now by invitation`)
    return { token: response.token, headers }
  }

  trusts(origin: string, request: Request) {
    return ownOrigins(request).concat(this.origins).includes(origin)
  }

  originHostnames() {
    return this.origins.map((origin) => new URL(origin).hostname)
  }

  async memberPrincipal(userId: string): Promise<Principal | null> {
    const adapter = await this.adapter()
    const member = await membershipOf(adapter, userId)
    const role = member ? roleOf(member) : undefined
    if (!role) return null
    const user = await adapter.findOne<{ id: string; name: string }>({
      model: 'user',
      where: [{ field: 'id', value: userId }],
    })
    if (!user) return null
    return { subject: { id: user.id, name: user.name }, role }
  }

  async acceptInvitation(invitationId: string, credential: Request) {
    const session = await this.auth.api.getSession({ headers: credential.headers })
    if (!session) throw new SignInNeeded()
    const invitee = { userId: session.user.id, email: session.user.email, sessionId: session.session.id }
    return this.members.accept(invitee, invitationId)
  }

  async accountProfile(caller: AccountCaller): Promise<AccountProfile> {
    return readAccountProfile(await this.adapter(), caller)
  }

  async updateAccountProfile(caller: AccountCaller, name: string): Promise<AccountProfile> {
    const updated = await updateAccountProfile(this.auth, await this.adapter(), caller, name)
    this.members.announce()
    return updated
  }

  async changeAccountPassword(caller: AccountCaller, input: ChangePasswordInput) {
    return changeAccountPassword(this.auth, await this.adapter(), caller, input)
  }

  async revokeAccountSessions(caller: AccountCaller) {
    return revokeAccountSessions(this.auth, await this.adapter(), caller)
  }

  private async authenticate(request: Request, use: SessionUse) {
    const fast = this.fastSession.verify(request, use)
    if (fast.kind === 'authenticated') return fast.principal
    if (fast.kind === 'unauthenticated') return null
    const session = await this.auth.api.getSession({
      headers: request.headers,
      query: { disableRefresh: use === 'recheck' },
    })
    if (!session) return null
    const adapter = await this.adapter()
    const member = await membershipOf(adapter, session.user.id)
    const role = member ? roleOf(member) : undefined
    if (!role) throw new NotAMember()
    return { subject: { id: session.user.id, name: session.user.name, email: session.user.email }, role }
  }

  async close() {
    this.db.close()
  }
}

export class SetupClosed extends Error {
  constructor() {
    super('This engine is already set up. Sign in instead, or ask its owner for an invitation.')
    this.name = 'SetupClosed'
  }
}

export class SetupRefused extends Error {
  constructor() {
    super("Setup needs the engine's launch token or the setup token from its log as the bearer credential")
    this.name = 'SetupRefused'
  }
}

export class SignInNeeded extends Error {
  constructor() {
    super('Sign in with the account the invitation was sent to, then accept it again.')
    this.name = 'SignInNeeded'
  }
}

export class NoAccounts extends Error {
  constructor() {
    super('This engine has no accounts: it was started without --auth')
    this.name = 'NoAccounts'
  }
}

function ownerOnly(path: string) {
  if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600))
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600)
  }
}

function originOf(value: string) {
  if (!URL.canParse(value)) {
    throw new Error(`--origin ${value}: give a URL such as https://mini.tailnet.ts.net`)
  }
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`--origin ${value}: only http and https origins can reach the engine`)
  }
  return url.origin
}
