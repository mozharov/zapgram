/** Wall-clock time per step of one tip, so a slow tip can be traced to the step that was slow. */
export type StepTimings = Record<string, number>

export type StepTimer = {
  /** Records the time since the previous step (or the start) under `name`, in whole ms. */
  step(name: string): void
  /** Steps recorded so far plus `total_ms` since the timer started. */
  snapshot(): StepTimings
}

export function createStepTimer(now: () => number = () => performance.now()): StepTimer {
  const startedAt = now()
  let last = startedAt
  const steps: StepTimings = {}
  return {
    step(name) {
      const at = now()
      steps[name] = Math.round(at - last)
      last = at
    },
    snapshot() {
      return {...steps, total_ms: Math.round(now() - startedAt)}
    },
  }
}
