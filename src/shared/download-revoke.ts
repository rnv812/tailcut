const MAX_HOLD_MS = 30 * 60_000

interface DeltaLike {
  id: number
  state?: { current?: string }
}

/**
 * Keeps a download's `blob:` URL alive for at least `delayMs` AND until Chrome reports the
 * download finished (`complete`, `interrupted`, or erased) when `chrome.downloads.onChanged` is
 * available. Subscribed before `chrome.downloads.download` so fast synchronous completions cannot
 * slip past the listener, and capped at 30 minutes so a dropped browser event cannot leak forever.
 */
export function beginDownloadRevoke(
  url: string,
  delayMs: number,
): { watch(id: number): void; abort(): void } {
  const onChanged = chrome.downloads?.onChanged
  if (!onChanged?.addListener) {
    return {
      abort: () => void setTimeout(() => URL.revokeObjectURL(url), 0),
      watch: () => void setTimeout(() => URL.revokeObjectURL(url), delayMs),
    }
  }

  const onErased = chrome.downloads?.onErased
  const earlyDeltas: DeltaLike[] = []
  const earlyErased: number[] = []
  let targetId: number | null = null
  let finished = false
  let delayElapsed = false
  let revoked = false
  let ceilingTimer: ReturnType<typeof setTimeout> | undefined

  const cleanup = (): void => {
    onChanged.removeListener(handleDelta as (delta: chrome.downloads.DownloadDelta) => void)
    onErased?.removeListener(handleErase)
    if (ceilingTimer !== undefined) {
      clearTimeout(ceilingTimer)
      ceilingTimer = undefined
    }
  }

  const revokeNow = (): void => {
    if (revoked) return
    revoked = true
    cleanup()
    URL.revokeObjectURL(url)
  }

  const markFinished = (): void => {
    if (finished) return
    finished = true
    cleanup()
    if (delayElapsed) revokeNow()
  }

  function handleDelta(delta: DeltaLike): void {
    if (targetId === null) {
      earlyDeltas.push(delta)
      return
    }
    if (delta.id !== targetId) return
    const state = delta.state?.current
    if (state === 'complete' || state === 'interrupted') markFinished()
  }

  function handleErase(erasedId: number): void {
    if (targetId === null) {
      earlyErased.push(erasedId)
      return
    }
    if (erasedId === targetId) markFinished()
  }

  onChanged.addListener(handleDelta as (delta: chrome.downloads.DownloadDelta) => void)
  onErased?.addListener(handleErase)

  return {
    abort() {
      cleanup()
      setTimeout(revokeNow, 0)
    },
    watch(id: number) {
      targetId = id
      for (const delta of earlyDeltas.splice(0)) handleDelta(delta)
      for (const erasedId of earlyErased.splice(0)) handleErase(erasedId)

      setTimeout(() => {
        delayElapsed = true
        if (finished) {
          revokeNow()
          return
        }
        ceilingTimer = setTimeout(revokeNow, MAX_HOLD_MS)
      }, delayMs)
    },
  }
}
