import { expect, test } from 'bun:test'
import { cliEnvironment } from './environment.ts'

test('only the variables a CLI needs are passed on, without the API keys', () => {
  const engine = {
    HOME: '/Users/ada',
    PATH: '/usr/bin:/bin',
    LANG: 'en_GB.UTF-8',
    LC_ALL: 'en_GB.UTF-8',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    OPENAI_API_KEY: 'sk-secret',
    CODEX_HOME: '/Users/ada/.codex',
  }

  expect(cliEnvironment(engine, 'darwin')).toEqual({
    HOME: '/Users/ada',
    PATH: '/usr/bin:/bin',
    LANG: 'en_GB.UTF-8',
    LC_ALL: 'en_GB.UTF-8',
  })
})

test("on Windows, the system's variables are passed on whatever their case, keeping it", () => {
  const engine = {
    Path: 'C:\\Windows\\system32;C:\\Windows',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    windir: 'C:\\Windows',
    SystemRoot: 'C:\\Windows',
    SystemDrive: 'C:',
    ProgramFiles: 'C:\\Program Files',
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Users\\ada',
    USERNAME: 'ada',
    USERPROFILE: 'C:\\Users\\ada',
    APPDATA: 'C:\\Users\\ada\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
    TEMP: 'C:\\Users\\ada\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\ada\\AppData\\Local\\Temp',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    OpenAI_Api_Key: 'sk-secret',
  }

  const passed = cliEnvironment(engine, 'win32')

  const { OpenAI_Api_Key: _key, ...expected } = engine
  expect(passed).toEqual(expected)
})

test('elsewhere, names are matched as they are spelled', () => {
  expect(cliEnvironment({ Path: '/usr/bin', windir: '/nowhere' }, 'linux')).toEqual({})
})

test("with a proxy, loopback is kept off it, so the CLI reaches Etlo's tools directly", () => {
  const engine = {
    HTTPS_PROXY: 'http://proxy.example.com:3128',
    NO_PROXY: '.internal.example.com',
  }

  expect(cliEnvironment(engine, 'darwin')).toEqual({
    HTTPS_PROXY: 'http://proxy.example.com:3128',
    NO_PROXY: '.internal.example.com,localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  })
})

test('a lowercase proxy gets loopback added too, without repeating what the list already has', () => {
  const engine = { http_proxy: 'http://proxy:3128', no_proxy: 'localhost,example.com' }

  expect(cliEnvironment(engine, 'linux')).toEqual({
    http_proxy: 'http://proxy:3128',
    no_proxy: 'localhost,example.com,127.0.0.1,::1',
    NO_PROXY: 'localhost,127.0.0.1,::1',
  })
})

test("on Windows, the proxy exceptions are one variable, whichever case it's in", () => {
  const engine = { HTTPS_PROXY: 'http://proxy:3128', No_Proxy: 'corp.example.com' }

  expect(cliEnvironment(engine, 'win32')).toEqual({
    HTTPS_PROXY: 'http://proxy:3128',
    No_Proxy: 'corp.example.com,localhost,127.0.0.1,::1',
  })
})

test('without a proxy, no exceptions are added', () => {
  expect(cliEnvironment({ PATH: '/usr/bin' }, 'darwin')).toEqual({ PATH: '/usr/bin' })
})
