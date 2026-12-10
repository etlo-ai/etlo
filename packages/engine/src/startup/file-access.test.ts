import { describe, expect, test } from 'bun:test'
import {
  type FileAccessArgs,
  fileAccessDefault,
  offersSignIns,
  parseFileAccess,
  parseNetworkAccess,
} from './file-access.ts'

const desktop: FileAccessArgs = {
  auth: false,
  secrets: '/data/secrets.json',
  secretsKeyFile: undefined,
  workspace: ['/home/ada/.etlo'],
}

describe('fileAccessDefault', () => {
  test('the desktop start reads the whole disk', () => {
    expect(fileAccessDefault(desktop)).toBe('process')
  })

  test('--auth confines paths to uploads/ however the secrets were supplied', () => {
    expect(fileAccessDefault({ ...desktop, auth: true })).toBe('uploads')
    expect(fileAccessDefault({ ...desktop, auth: true, secretsKeyFile: '/data/secrets.key' })).toBe('uploads')
  })

  test('a key file, the keychain or named workspaces mean a served or headless start', () => {
    expect(fileAccessDefault({ ...desktop, secretsKeyFile: '/data/secrets.key' })).toBe('uploads')
    expect(fileAccessDefault({ ...desktop, secrets: undefined })).toBe('uploads')
    expect(fileAccessDefault({ ...desktop, workspace: ['team=/workspaces/team'] })).toBe('uploads')
    expect(fileAccessDefault({ ...desktop, workspace: ['/a', 'b=/b'] })).toBe('uploads')
  })
})

describe('parseNetworkAccess', () => {
  test('a typed host may be private for the desktop start only; an explicit value wins', () => {
    expect(parseNetworkAccess(undefined, desktop)).toBe('private')
    expect(parseNetworkAccess(undefined, { ...desktop, auth: true })).toBe('public')
    expect(parseNetworkAccess(undefined, { ...desktop, secretsKeyFile: '/data/secrets.key' })).toBe('public')
    expect(parseNetworkAccess('private', { ...desktop, auth: true })).toBe('private')
    expect(parseNetworkAccess('public', desktop)).toBe('public')
    expect(() => parseNetworkAccess('lan', desktop)).toThrow('"private"')
  })
})

describe('parseFileAccess', () => {
  test('an explicit value wins; anything else is refused with both choices named', () => {
    expect(parseFileAccess('process', { ...desktop, auth: true })).toBe('process')
    expect(parseFileAccess('uploads', desktop)).toBe('uploads')
    expect(parseFileAccess(undefined, desktop)).toBe('process')
    expect(() => parseFileAccess('all', desktop)).toThrow('"process"')
  })
})

describe('offersSignIns', () => {
  test('provider sign-in is offered by the desktop start only', () => {
    expect(offersSignIns(desktop)).toBe(true)
    expect(offersSignIns({ ...desktop, auth: true })).toBe(false)
    expect(offersSignIns({ ...desktop, secretsKeyFile: '/data/secrets.key' })).toBe(false)
    expect(offersSignIns({ ...desktop, workspace: ['team=/workspaces/team'] })).toBe(false)
  })
})
