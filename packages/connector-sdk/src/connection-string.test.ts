import { describe, expect, test } from 'bun:test'
import { parseConnectionString } from './connection-string.ts'

const parsed = (text: string) => parseConnectionString(text, 'postgres')

function refusal(text: string) {
  const outcome = parsed(text)
  if (outcome.status !== 'refused') throw new Error(`${text} was parsed`)
  return outcome.message
}

describe('a pasted Postgres URI', () => {
  test('fills host, port, database, user and password', () => {
    expect(parsed('postgres://etlo:s3cret@db.example.com:6543/shop')).toEqual({
      status: 'parsed',
      fields: { host: 'db.example.com', port: '6543', database: 'shop', user: 'etlo', password: 's3cret' },
      sslmode: 'unset',
      ignored: [],
    })
  })

  test('takes postgresql:// too, in any case, and leaves out what it does not give', () => {
    expect(parsed('PostgreSQL://db.example.com')).toEqual({
      status: 'parsed',
      fields: { host: 'db.example.com' },
      sslmode: 'unset',
      ignored: [],
    })
  })

  test('decodes percent-encoded user, password and database', () => {
    const outcome = parsed('postgresql://postgres.abcd:p%40ss%2Fw%3Ard@aws-0.pooler.supabase.com/my%20db')
    expect(outcome).toMatchObject({
      fields: { user: 'postgres.abcd', password: 'p@ss/w:rd', database: 'my db' },
    })
  })

  test('reads an IPv6 host in brackets with its port', () => {
    expect(parsed('postgres://u@[2001:db8::1]:5433/d')).toMatchObject({
      fields: { host: '2001:db8::1', port: '5433', database: 'd', user: 'u' },
    })
  })

  test('reads settings from the query, and the TLS mode', () => {
    expect(
      parsed('postgres://db.example.com/shop?user=etlo&password=pw&port=5434&sslmode=verify-full'),
    ).toEqual({
      status: 'parsed',
      fields: { host: 'db.example.com', port: '5434', database: 'shop', user: 'etlo', password: 'pw' },
      sslmode: 'verify-full',
      ignored: [],
    })
  })

  test('lists the parameters Etlo sets itself and leaves out', () => {
    expect(
      parsed('postgres://h/d?channel_binding=require&application_name=psql&options=-c%20x%3Dy'),
    ).toMatchObject({ ignored: ['channel_binding', 'application_name', 'options'] })
  })
})

describe('a pasted key=value string', () => {
  test('fills the same fields', () => {
    expect(parsed('host=db.example.com port=5432 dbname=shop user=etlo password=s3cret')).toEqual({
      status: 'parsed',
      fields: { host: 'db.example.com', port: '5432', database: 'shop', user: 'etlo', password: 's3cret' },
      sslmode: 'unset',
      ignored: [],
    })
  })

  test('reads quoted values with escaped quotes and backslashes, and spaces around =', () => {
    expect(parsed(`host = db  password = 'it\\'s a \\\\ secret' dbname='my db'`)).toMatchObject({
      fields: { host: 'db', password: "it's a \\ secret", database: 'my db' },
    })
  })
})

describe('the parser refuses', () => {
  test.each([
    ['sslrootcert', 'postgres://h/d?sslrootcert=/etc/ca.pem'],
    ['sslkey', 'host=h sslkey=/home/me/.postgresql/postgresql.key'],
    ['passfile', 'host=h passfile=/home/me/.pgpass'],
    ['service', 'service=prod'],
  ])('a parameter that names a file (%s), saying which', (name, text) => {
    const message = refusal(text)
    expect(message).toContain(name)
    expect(message).toContain('file')
  })

  test('a parameter it does not know', () => {
    expect(refusal('postgres://h/d?colour=blue')).toContain('colour')
  })

  test('more than one host', () => {
    expect(refusal('postgres://a.example.com,b.example.com/d')).toContain('one host')
    expect(refusal('host=a,b dbname=d')).toContain('one host')
  })

  test('a socket path for a host', () => {
    expect(refusal('host=/var/run/postgresql dbname=d')).toContain('socket')
  })

  test('a port that is not a port number', () => {
    expect(refusal('postgres://h:99999/d')).toContain('99999')
    expect(refusal('port=abc host=h')).toContain('abc')
  })

  test('a TLS mode Postgres does not have', () => {
    expect(refusal('postgres://h/d?sslmode=sometimes')).toContain('sometimes')
  })

  test('another scheme, or text that is no connection string', () => {
    expect(refusal('mysql://h/d')).toContain('postgres://')
    expect(refusal('just some words')).toContain('postgres://')
    expect(refusal('')).toContain('postgres://')
  })

  test('broken percent-encoding and an unclosed quote', () => {
    expect(refusal('postgres://u:%zz@h/d')).toContain('percent')
    expect(refusal("host=h password='open")).toContain('quote')
  })

  test('without repeating the password it was given', () => {
    expect(refusal('postgres://u:hunter22@h/d?colour=blue')).not.toContain('hunter22')
    expect(refusal("host=h password='hunter22")).not.toContain('hunter22')
  })
})
