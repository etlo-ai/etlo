export type EngineAddressEvent =
  | { type: 'address-typed'; address: string }
  | { type: 'nearby-connect-failed'; url: string; guessed: boolean }
  | { type: 'address-connected' }

export const addressTyped = (address: string): string => address

export const canConnect = (address: string): boolean => address.trim() !== ''

export function engineAddressReducer(address: string, event: EngineAddressEvent): string {
  switch (event.type) {
    case 'address-typed':
      return event.address
    case 'nearby-connect-failed':
      return event.guessed ? event.url : address
    case 'address-connected':
      return ''
  }
}
