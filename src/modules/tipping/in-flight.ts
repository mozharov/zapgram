/**
 * One tip per sender at a time.
 *
 * A slow LNbits makes /tip take tens of seconds, and a sender who sees nothing types it again.
 * The second command is a new message, so the per-message claim cannot see it as a duplicate and
 * it would debit twice. While a tip of this sender is in flight, any further one is refused
 * before it touches a wallet. The lock lives in this process only: the bot is a single instance.
 */
export type TipInFlight = {
  /** Returns a release function, or `null` when this sender already has a tip in flight. */
  tryAcquire(userId: number): (() => void) | null
}

export function createTipInFlight(): TipInFlight {
  const active = new Set<number>()
  return {
    tryAcquire(userId) {
      if (active.has(userId)) return null
      active.add(userId)
      let released = false
      return () => {
        if (released) return
        released = true
        active.delete(userId)
      }
    },
  }
}
