interface ZodGlobalConfigHost {
  __zod_globalConfig?: { jitless?: boolean }
}

const host = globalThis as ZodGlobalConfigHost
host.__zod_globalConfig = { ...host.__zod_globalConfig, jitless: true }
