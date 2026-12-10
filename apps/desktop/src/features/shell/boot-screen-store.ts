import { createStore } from '~/lib/store'

export interface BootScreenDependencies {
  scheduleFrame: (callback: () => void) => () => void
  setDomDone: (done: boolean) => void
}

function browserBootScreenDependencies(): BootScreenDependencies {
  return {
    scheduleFrame: (callback) => {
      const id = requestAnimationFrame(callback)
      return () => cancelAnimationFrame(id)
    },
    setDomDone: (done) => {
      document.getElementById('boot')?.classList.toggle('done', done)
    },
  }
}

export function createBootScreenStore(
  dependencies: BootScreenDependencies = browserBootScreenDependencies(),
) {
  let holding = 0
  let cancelFrame: (() => void) | undefined

  function cancelPendingDismiss() {
    cancelFrame?.()
    cancelFrame = undefined
  }

  return createStore(false, (read, publish) => {
    function dismissBoot() {
      if (read()) return
      dependencies.setDomDone(true)
      publish(true)
    }

    function showBoot() {
      if (!read()) return
      dependencies.setDomDone(false)
      publish(false)
    }

    function dismissSoon() {
      cancelPendingDismiss()
      cancelFrame = dependencies.scheduleFrame(() => {
        cancelFrame = undefined
        if (holding === 0) dismissBoot()
      })
    }

    return {
      hold: () => {
        holding += 1
        cancelPendingDismiss()
        showBoot()
      },
      release: () => {
        holding = Math.max(0, holding - 1)
        dismissSoon()
      },
      handOff: () => {
        dismissSoon()
      },
    }
  })
}

export const bootScreenStore = createBootScreenStore()
