import type { SignInId } from '../../shared/types.ts'

const LISTED: Record<SignInId, true> = { claude: true, chatgpt: true }

export const SIGN_IN_IDS = Object.keys(LISTED) as SignInId[]

export function isSignInId(value: unknown): value is SignInId {
  return SIGN_IN_IDS.some((id) => id === value)
}

export function signInId(value: string): SignInId {
  if (isSignInId(value)) return value
  throw new Error(`Unknown sign-in "${value}"; give ${SIGN_IN_IDS.join(' or ')}`)
}

export class NoSignIns extends Error {
  constructor() {
    super('Provider sign-in is only offered by the desktop app on its own machine; use an API key here')
    this.name = 'NoSignIns'
  }
}

export interface CliProgram {
  url: string
  sha256: string
  size: number
  executable: string
  tarEntry?: string
}

export interface CliBuild extends CliProgram {
  companions?: CliProgram[]
}

export interface CliRelease {
  cli: 'claude-code' | 'codex'
  version: string
  oldestUsable: string
  builds: Partial<Record<string, CliBuild>>
}

export type CliManifest = Partial<Record<SignInId, CliRelease>>

export const currentPlatform = () => `${process.platform}-${process.arch}`

export const PINNED_CLIS: CliManifest = {
  claude: {
    cli: 'claude-code',
    version: '2.1.337',
    oldestUsable: '2.1.337',
    builds: {
      'darwin-arm64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/darwin-arm64/claude',
        sha256: '75b51a9f6ec341865954479a8ea2096e4831222816712b51bb32ace1ee45657f',
        size: 412399232,
        executable: 'claude',
      },
      'darwin-x64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/darwin-x64/claude',
        sha256: 'c42fbaf51be2563b983cc7ec7926688fa1dc994857c1c550220b0099fcdf4d8f',
        size: 426648368,
        executable: 'claude',
      },
      'linux-x64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/linux-x64/claude',
        sha256: 'e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282',
        size: 428306920,
        executable: 'claude',
      },
      'linux-arm64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/linux-arm64/claude',
        sha256: '1159d8c5981163c3c988f8f543f0314ae2decee19d9c97926bad203ce93fb5ca',
        size: 411100672,
        executable: 'claude',
      },
      'win32-x64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/win32-x64/claude.exe',
        sha256: '22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a',
        size: 381035680,
        executable: 'claude.exe',
      },
      'win32-arm64': {
        url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/win32-arm64/claude.exe',
        sha256: '09e6e34667b9e6454ae6fb09c36c133a93f2253182f649c3e7951d16abb785ff',
        size: 416032928,
        executable: 'claude.exe',
      },
    },
  },
  chatgpt: {
    cli: 'codex',
    version: '0.171.0',
    oldestUsable: '0.166.0',
    builds: {
      'darwin-arm64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-aarch64-apple-darwin.tar.gz',
        sha256: '9414c8c967f110b11e8324c0cfa2b20f012094ef890110a561c92ee535a2681a',
        size: 117221737,
        executable: 'codex',
        tarEntry: 'codex-aarch64-apple-darwin',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-aarch64-apple-darwin.tar.gz',
            sha256: '7a05606c29b08cc44b50689e9aa3ec17f766a726abd6105cc9fa5306ee6335a7',
            size: 25336598,
            executable: 'codex-code-mode-host',
            tarEntry: 'codex-code-mode-host-aarch64-apple-darwin',
          },
        ],
      },
      'darwin-x64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-x86_64-apple-darwin.tar.gz',
        sha256: '6f9b1144ffaa64aa12bf30f312405b266b84c433bae9f070be10245762c7aa44',
        size: 127471146,
        executable: 'codex',
        tarEntry: 'codex-x86_64-apple-darwin',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-x86_64-apple-darwin.tar.gz',
            sha256: '81cc6b41197806579fd237d95745e93e9b4ae7460f8061f686d65344ba5cf59c',
            size: 27310621,
            executable: 'codex-code-mode-host',
            tarEntry: 'codex-code-mode-host-x86_64-apple-darwin',
          },
        ],
      },
      'linux-x64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-x86_64-unknown-linux-musl.tar.gz',
        sha256: '01baa2e47809f8597be5b2f8abd4e4dfe3fb5bcb6e504c2fbaaad97056c15e8d',
        size: 122664925,
        executable: 'codex',
        tarEntry: 'codex-x86_64-unknown-linux-musl',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz',
            sha256: 'd78619030c1b8d0a4d9c9c67667c1bfa23ad9d9edc63d87ffeaa86796f3d868c',
            size: 27435775,
            executable: 'codex-code-mode-host',
            tarEntry: 'codex-code-mode-host-x86_64-unknown-linux-musl',
          },
        ],
      },
      'linux-arm64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-aarch64-unknown-linux-musl.tar.gz',
        sha256: 'bcf50b836385e51bd2976ab2bbe92b1b08a1cbe37712eb8dbe378aa78d24871c',
        size: 124436451,
        executable: 'codex',
        tarEntry: 'codex-aarch64-unknown-linux-musl',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-aarch64-unknown-linux-musl.tar.gz',
            sha256: '7669c881b78669b5f13ddb99996b5cef3fb10dab5b69f43be31d19e82e9cd62b',
            size: 27590334,
            executable: 'codex-code-mode-host',
            tarEntry: 'codex-code-mode-host-aarch64-unknown-linux-musl',
          },
        ],
      },
      'win32-x64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-x86_64-pc-windows-msvc.exe.tar.gz',
        sha256: '4cfd8acd6dd74ccba36393c33b460907e907a8c19051e16a0d0a9783ae0246c5',
        size: 135280364,
        executable: 'codex.exe',
        tarEntry: 'codex-x86_64-pc-windows-msvc.exe',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-x86_64-pc-windows-msvc.exe.tar.gz',
            sha256: 'c2cf1a71e04772e6775b3ce7ebde161da4b8efc330bb4569bca31deaa657a545',
            size: 31033774,
            executable: 'codex-code-mode-host.exe',
            tarEntry: 'codex-code-mode-host-x86_64-pc-windows-msvc.exe',
          },
        ],
      },
      'win32-arm64': {
        url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-aarch64-pc-windows-msvc.exe.tar.gz',
        sha256: '6c1e4aff77eff3653e444f633922ea05f773f43e791f79ec6de33c44a2ca4577',
        size: 123970349,
        executable: 'codex.exe',
        tarEntry: 'codex-aarch64-pc-windows-msvc.exe',
        companions: [
          {
            url: 'https://github.com/openai/codex/releases/download/rust-v0.171.0/codex-code-mode-host-aarch64-pc-windows-msvc.exe.tar.gz',
            sha256: '63885e7438bd2ab88917412f9bb84c897992301d8118133751f60e742b206437',
            size: 29539734,
            executable: 'codex-code-mode-host.exe',
            tarEntry: 'codex-code-mode-host-aarch64-pc-windows-msvc.exe',
          },
        ],
      },
    },
  },
}
