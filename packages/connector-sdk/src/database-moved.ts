export const databaseMoved = (
  databaseBy: readonly string[],
  saved: Record<string, unknown>,
  changes: Record<string, unknown>,
) => databaseBy.some((key) => key in changes && String(saved[key]) !== String(changes[key]))
