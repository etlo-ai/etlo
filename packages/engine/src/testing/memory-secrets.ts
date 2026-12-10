import type { SecretStore } from '../workspace/secrets.ts'

export function memorySecrets(): SecretStore {
  const values = new Map<string, string>()
  return {
    get: async (sourceId, key) => values.get(`${sourceId}/${key}`) ?? null,
    set: async (sourceId, key, value) => void values.set(`${sourceId}/${key}`, value),
    delete: async (sourceId, key) => void values.delete(`${sourceId}/${key}`),
  }
}
