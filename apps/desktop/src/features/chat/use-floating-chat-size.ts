import {
  createFloatingChatSizeStore,
  MAX_FLOATING_HEIGHT,
  MAX_FLOATING_WIDTH,
  type FloatingResizeAxis,
} from '~/features/chat/floating-chat-size-store'
import { pointerDragHandleProps } from '~/lib/browser'
import { useMount, useStore } from '~/lib/effect-store'
import { readStored, writeStored } from '~/lib/storage'

const STORAGE_KEY = 'etlo:floating-chat-size'

const floatingChatSizeStore = createFloatingChatSizeStore({
  readSaved: () => readStored(STORAGE_KEY),
  writeSaved: (value) => writeStored(STORAGE_KEY, value),
  readViewport: () => ({
    width: typeof window === 'undefined' ? MAX_FLOATING_WIDTH + 280 : window.innerWidth,
    height: typeof window === 'undefined' ? MAX_FLOATING_HEIGHT + 84 : window.innerHeight,
  }),
})

export function floatingResizeHandleProps(axis: FloatingResizeAxis) {
  return pointerDragHandleProps({
    onStart: (event) => floatingChatSizeStore.start(axis, event.clientX, event.clientY),
    onMove: (event) => floatingChatSizeStore.move(event.clientX, event.clientY),
    onEnd: () => floatingChatSizeStore.end(),
    onCancel: () => floatingChatSizeStore.cancel(),
    onDoubleClick: () => floatingChatSizeStore.reset(),
  })
}

export function useCancelFloatingResizeOnUnmount() {
  useMount(() => () => floatingChatSizeStore.cancel())
}

export function useFloatingChatSize() {
  const { width, height, drag } = useStore(floatingChatSizeStore)
  return { width, height, resizing: drag !== undefined }
}
