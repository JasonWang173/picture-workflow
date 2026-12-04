export const SYNC_INTERVAL_MS = 10_000

/** One request at a time; hidden/unmounted/busy views abort their optional work. */
export function startVisiblePolling(check: (signal: AbortSignal) => Promise<number | void>) {
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let stopped = false
  const stop = () => {
    clearTimeout(timer)
    controller?.abort()
    controller = null
    running = false
  }
  const run = async () => {
    if (stopped || document.hidden || running) return
    clearTimeout(timer)
    const request = new AbortController()
    controller = request
    running = true
    let delay = SYNC_INTERVAL_MS
    try { delay = (await check(request.signal)) ?? SYNC_INTERVAL_MS } catch { /* Retain usable local data. */ }
    if (controller !== request || stopped) return
    running = false
    timer = setTimeout(() => { void run() }, Math.max(1000, Math.min(SYNC_INTERVAL_MS, delay)))
  }
  const visibility = () => { if (document.hidden) stop(); else void run() }
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('focus', run)
  void run()
  return () => {
    stopped = true
    stop()
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('focus', run)
  }
}
