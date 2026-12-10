import { z } from 'zod'
import { positiveDuration, templates, text } from './spec-primitives.ts'

const secretKey = (description: string) =>
  z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
    .describe(description)

const oauthClient = {
  clientId: text('The OAuth client id (template), e.g. "{{ config.client_id }}".'),
  clientSecret: text('The OAuth client secret (template), e.g. "{{ secrets.client_secret }}".'),
  clientAuth: z
    .enum(['body', 'basic'])
    .default('body')
    .describe(
      "How the client id and secret are sent: body (default) as the request's client_id and client_secret, or basic " +
        'as HTTP Basic authentication, for a token endpoint that takes only that.',
    ),
}

const DEFAULT_JWT_LIFETIME = 'PT1H'

const signedJwt = {
  algorithm: z
    .enum(['RS256', 'ES256'])
    .describe(
      'The signing algorithm: RS256 for an RSA key (e.g. a Google service account key), ES256 for a P-256 EC key.',
    ),
  key: text(
    'The private key (template), PEM text as the provider hands it out (BEGIN PRIVATE KEY). It must come from a ' +
      'secret setting, e.g. "{{ secrets.private_key }}", or "{{ $parseJson(secrets.key_file).private_key }}" when the ' +
      'user pastes a JSON key file. The key never leaves the machine: only the signature is sent.',
  ),
  header: templates(
    'Header fields besides alg and typ (templates), e.g. { "kid": "{{ config.key_id }}" } for an API that names ' +
      'the key it should verify with.',
  ),
  claims: z
    .record(z.string(), z.unknown())
    .default({})
    .describe(
      'The claims (strings are templates), e.g. { "iss": "{{ config.issuer_id }}", "aud": "https://api.example.com" }, ' +
        'and the scope or subject the API asks for. iat and exp are set from the signing time and lifetime, so they ' +
        "aren't written here.",
    ),
  lifetime: z
    .string()
    .refine(positiveDuration, 'an ISO 8601 duration, e.g. PT1H')
    .default(DEFAULT_JWT_LIFETIME)
    .describe(
      'How long each JWT is valid, as an ISO 8601 duration, default PT1H: exp is iat plus this. Some APIs cap it ' +
        '(e.g. at 20 minutes); a new JWT is signed shortly before it expires.',
    ),
}

const tokenCredentialsSchema = z
  .discriminatedUnion('type', [
    z
      .object({ type: z.literal('client_credentials'), ...oauthClient })
      .describe('OAuth client credentials grant: the client signs in as itself, with no user involved.'),
    z
      .object({
        type: z.literal('refresh_token'),
        ...oauthClient,
        refreshToken: secretKey(
          'Key of the secret config field holding the refresh token, e.g. refresh_token (a key, not a template).',
        ),
        refreshTokenPath: z
          .string()
          .default('refresh_token')
          .describe(
            'Where a new refresh token is in the response. Some providers rotate refresh tokens and the old one stops ' +
              'working, so one found here replaces the stored secret. Default refresh_token.',
          ),
      })
      .describe(
        "OAuth refresh token grant with the user's own OAuth client: the user creates the client in the tool, " +
          'authorizes it once, and enters its id, secret and refresh token. The setup steps walk them through it.',
      ),
    z
      .object({
        type: z.literal('password'),
        username: text('Username (template).'),
        password: text('Password (template).'),
        clientId: z
          .string()
          .optional()
          .describe('The OAuth client id (template), when the endpoint asks for one.'),
        clientSecret: z
          .string()
          .optional()
          .describe('The OAuth client secret (template), when the endpoint asks for one.'),
        clientAuth: oauthClient.clientAuth,
      })
      .describe("OAuth password grant: the user's own username and password, exchanged for a token."),
    z
      .object({ type: z.literal('jwt_bearer'), ...signedJwt })
      .describe(
        'OAuth JWT bearer grant (RFC 7523): a JWT signed with the private key is sent as the assertion, with ' +
          'grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, e.g. for a Google service account key.',
      ),
    z
      .object({ type: z.literal('login') })
      .describe(
        "A login request of the API's own, e.g. one that swaps an API key or a username and password for a session " +
          'token: the request sends params, headers and body as written and nothing else.',
      ),
  ])
  .meta({ id: 'TokenCredentials', description: 'What a token exchange sends to get a token.' })

const tokenAttachSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('bearer') }).describe('Sends Authorization: Bearer <token>.'),
    z
      .object({
        type: z.literal('header'),
        name: text('Header name, e.g. X-Session-Token.'),
        prefix: z
          .string()
          .default('')
          .describe('Text before the token, e.g. "Token " for Authorization: Token <token>.'),
      })
      .describe('Sends the token in a request header.'),
    z
      .object({ type: z.literal('query'), name: text('Query parameter name, e.g. access_token.') })
      .describe('Sends the token as a query parameter.'),
  ])
  .meta({
    id: 'TokenAttach',
    description: 'How each request carries the token a token exchange got, or the JWT a jwt auth signed.',
  })

const authExtraSchema = z
  .object({
    headers: templates(
      'Headers (templates), e.g. { "DD-APPLICATION-KEY": "{{ secrets.application_key }}" }.',
    ),
    params: templates('Query parameters (templates), e.g. { "accessKey": "{{ secrets.access_key }}" }.'),
    body: templates(
      "Fields (templates) set in the JSON body of every request to baseUrl's origin that sends one, e.g. " +
        '{ "secret": ' +
        '"{{ secrets.secret }}" }. One that is a single expression keeps its value\'s type.',
    ),
  })
  .meta({
    id: 'AuthExtra',
    description:
      "What every request to baseUrl's origin sends beside the auth's own credential: a second key, an account token, a client id " +
      'the API also wants in a header, credentials an API takes in the body. A value that reads an optional ' +
      'setting left empty, or that comes out empty, is not sent.',
  })

const authExtra = { extra: authExtraSchema.default({ headers: {}, params: {}, body: {} }) }

const tokenExchangeSchema = z
  .object({
    type: z.literal('token_exchange'),
    url: text(
      'The token endpoint (template), a full URL, e.g. https://login.example.com/oauth/token. Its host must be in hosts.',
    ),
    method: z
      .enum(['POST', 'GET'])
      .default('POST')
      .describe('POST (default), or GET for a login endpoint that takes its fields in the query string.'),
    in: z
      .enum(['form', 'json', 'query'])
      .default('form')
      .describe(
        "How a POST sends the request's fields: form (default, what OAuth token endpoints take), json, or query.",
      ),
    credentials: tokenCredentialsSchema,
    params: templates('Query parameters of the token request (templates).'),
    headers: templates('Headers of the token request (templates).'),
    body: z
      .record(z.string(), z.unknown())
      .default({})
      .describe(
        'Fields sent besides the grant\'s own (strings are templates), e.g. { "scope": "read" }, or a login ' +
          'request\'s whole body, e.g. { "apiKey": "{{ secrets.api_key }}" }.',
      ),
    token: z
      .string()
      .default('access_token')
      .describe('Where the token is in the response, e.g. data.session.token. Default access_token.'),
    expiresIn: z
      .string()
      .default('expires_in')
      .describe("Where the token's lifetime in seconds is in the response. Default expires_in."),
    expiresAt: z
      .string()
      .optional()
      .describe(
        'Where the time the token expires is in the response (ISO 8601 or Unix seconds), for an API that sends that ' +
          'instead of a lifetime.',
      ),
    lifetime: z
      .string()
      .refine(positiveDuration, 'an ISO 8601 duration, e.g. PT1H')
      .optional()
      .describe(
        "The token's lifetime when the response doesn't say, as an ISO 8601 duration, e.g. PT1H. Without either, " +
          'the token is used until the API refuses it.',
      ),
    attach: tokenAttachSchema.default({ type: 'bearer' }),
    ...authExtra,
  })
  .describe(
    "Trades credentials at a token endpoint for a token, then sends that token with every request to baseUrl's " +
      'origin. The token is ' +
      'fetched again shortly before it expires and once when the API answers 401, and is kept in memory for the sync ' +
      'only, never stored. Covers OAuth client credentials, refresh token, password and JWT bearer grants, and ' +
      'login endpoints.',
  )

const signedJwtAuthSchema = z
  .object({
    type: z.literal('jwt'),
    ...signedJwt,
    attach: tokenAttachSchema.default({ type: 'bearer' }),
    ...authExtra,
  })
  .describe(
    'Signs a JWT with a private key and sends the JWT itself as the token, for an API that takes it with no token ' +
      'endpoint in between. A new one is signed shortly before it expires and once when the API answers 401. For an ' +
      'API that trades the JWT for a token instead, use token_exchange with jwt_bearer credentials.',
  )

export const authSchema = z
  .discriminatedUnion('type', [
    z
      .object({ type: z.literal('none'), ...authExtra })
      .describe('No credential of its own; extra can still send keys an API takes in other places.'),
    z
      .object({
        type: z.literal('bearer'),
        token: text('The token (template), e.g. "{{ secrets.token }}".'),
        ...authExtra,
      })
      .describe('Sends Authorization: Bearer <token>.'),
    z
      .object({
        type: z.literal('header'),
        name: text('Header name, e.g. X-API-Key, or Authorization for schemes other than Bearer.'),
        value: text('Header value (template), e.g. "{{ secrets.api_key }}" or "token {{ secrets.token }}".'),
        ...authExtra,
      })
      .describe(
        'Sends a key or token in a request header; none while the value reads an optional setting left empty, ' +
          'or comes out empty, as an optional key does.',
      ),
    z
      .object({
        type: z.literal('query'),
        name: text('Query parameter name, e.g. api_key.'),
        value: text('Its value (template).'),
        ...authExtra,
      })
      .describe(
        "Sends a key as a query parameter on every request to baseUrl's origin; none while the value reads an " +
          'optional setting left ' +
          'empty, or comes out empty.',
      ),
    z
      .object({
        type: z.literal('basic'),
        username: text('Username (template).'),
        password: text('Password (template); "" when the API only uses a username.'),
        ...authExtra,
      })
      .describe('HTTP Basic authentication.'),
    tokenExchangeSchema,
    signedJwtAuthSchema,
  ])
  .meta({
    id: 'Auth',
    description:
      "How every request to baseUrl's origin (scheme, host and port) authenticates; a page or file link on another " +
      'origin is sent without auth. Credentials come from secret config fields as {{ secrets.key }}. Auth ' +
      '(with its extra, a token exchange and a signed JWT) is the only part of a spec that reads secrets, so a ' +
      "secret goes only where auth sends it, never to a URL, param, header or body an agent's edit could aim " +
      'elsewhere: a template outside auth that reads secrets.key, or the whole input with $ or $$, is refused.',
  })
