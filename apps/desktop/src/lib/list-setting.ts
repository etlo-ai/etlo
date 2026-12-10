export const parseList = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

export const listText = (value: unknown) =>
  Array.isArray(value) ? value.join('\n') : value === undefined || value === null ? '' : String(value)
