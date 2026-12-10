import { describe, expect, test } from 'bun:test'
import { hiddenSettingsSections } from '~/features/settings/settings-nav'

describe('hiddenSettingsSections', () => {
  test('shows Sharing and hides Account and Members in local desktop token mode', () => {
    expect(
      hiddenSettingsSections({
        auth: 'token',
        setup: false,
        signedIn: true,
        canManage: true,
        hasDesktop: true,
      }),
    ).toEqual(['account', 'members'])
  })

  test('hides Account and Members before initial owner setup finishes', () => {
    expect(
      hiddenSettingsSections({
        auth: 'session',
        setup: true,
        signedIn: true,
        canManage: true,
        hasDesktop: true,
      }),
    ).toEqual(['account', 'members'])
  })

  test('hides Sharing in served browser mode while showing Account and role-gated Members', () => {
    expect(
      hiddenSettingsSections({
        auth: 'session',
        setup: false,
        signedIn: true,
        canManage: true,
        hasDesktop: false,
      }),
    ).toEqual(['sharing'])
    expect(
      hiddenSettingsSections({
        auth: 'session',
        setup: false,
        signedIn: true,
        canManage: false,
        hasDesktop: false,
      }),
    ).toEqual(['sharing', 'members'])
  })

  test('shows Sharing, Account, and Members on desktop once session auth is set up', () => {
    expect(
      hiddenSettingsSections({
        auth: 'session',
        setup: false,
        signedIn: true,
        canManage: true,
        hasDesktop: true,
      }),
    ).toEqual([])
  })

  test('hides Account and Members before identity is loaded', () => {
    expect(
      hiddenSettingsSections({
        auth: 'session',
        setup: false,
        signedIn: false,
        canManage: false,
        hasDesktop: true,
      }),
    ).toEqual(['account', 'members'])
  })
})
