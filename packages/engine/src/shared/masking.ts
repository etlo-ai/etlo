export type MaskSecrets = (texts: string[]) => Promise<string[]>

export async function maskTextSafe(text: string, mask: MaskSecrets, fallback: string): Promise<string> {
  try {
    const [masked] = await mask([text])
    return masked ?? fallback
  } catch {
    return fallback
  }
}

export async function maskManySafe(
  texts: string[],
  mask: MaskSecrets,
  fallback: string | ((index: number) => string),
): Promise<string[]> {
  if (texts.length === 0) return []
  const fallbackAt = typeof fallback === 'function' ? fallback : () => fallback
  try {
    const masked = await mask(texts)
    return texts.map((_, index) => masked[index] ?? fallbackAt(index))
  } catch {
    return texts.map((_, index) => fallbackAt(index))
  }
}
