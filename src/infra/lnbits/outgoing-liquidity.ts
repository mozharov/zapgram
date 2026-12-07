import {InsufficientFundsError} from '@core/errors/insufficient-funds.js'
import {InvoiceAlreadyPaidError} from '@core/errors/invoice-already-paid.js'
import {SendPausedError} from '@core/errors/send-paused.js'
import {decodeInvoice} from '@core/lightning/decode-invoice.js'
import {backendCoversOutgoingPayment} from '@core/lnbits/outgoing-liquidity.js'
import {HTTPError} from 'got'
import type {AppLogger} from '../logger.js'

/** Short enough that a refilled channel is visible on the next send, long enough to spare LNbits. */
export const BACKEND_LIQUIDITY_CACHE_MS = 45_000

/** A failed status read stays fail-open, but the next pay must not wait on the same hang. */
export const BACKEND_LIQUIDITY_FAILURE_CACHE_MS = 5_000

export const SEND_PAUSED_NO_BACKEND_LIQUIDITY = 'send_paused_no_backend_liquidity'
export const BACKEND_LIQUIDITY_CHECK_FAILED = 'backend_liquidity_check_failed'
export const BACKEND_LIQUIDITY_MODE = 'backend_liquidity_mode'
export const BACKEND_FUNDING_SOURCE_STATE = 'backend_funding_source_state'

/**
 * Why a check did not produce a usable balance. The payment still proceeds.
 * Values are codes, never response bodies: an NWC error string can contain the connection URL.
 */
export type LiquidityCheckReason =
  | 'unauthorized'
  | 'not_found'
  | 'http_error'
  | 'timeout'
  | 'balance_missing'
  | 'invalid_response'
  | 'classify_failed'
  | 'fee_reserve'
  | 'invalid_invoice'

export type FundingSourceDownReason = 'void_wallet' | 'funding_source_error'

export type FundingSourceState = {state: 'down' | 'up'; reason: FundingSourceDownReason | 'ok'}

export type BalanceRead =
  | {ok: true; balanceMsat: number}
  | {ok: false; reason: LiquidityCheckReason; down?: false}
  | {ok: false; down: true; reason: FundingSourceDownReason}

export type InvoiceOrigin = 'internal' | 'external' | 'unknown'

export type ClassifyProbe = 'ok' | 'failed' | 'missing_bearer' | 'skipped'

export type LiquidityMode = {
  mode: 'active' | 'degraded' | 'disabled' | 'down'
  reason:
    | 'ok'
    | 'missing_bearer'
    | 'zero_balance'
    | 'guard_off'
    | LiquidityCheckReason
    | FundingSourceDownReason
    | 'check_failed'
  /** Whether the admin payment list used to classify invoices answered. */
  classify: ClassifyProbe
}

/** Amount held against the cached balance until the pay settles or is released. */
export type LiquidityHold = {
  msat: number
  generation: number
  paymentHash: string
  walletId: string
}

export type OutgoingLiquidityGuard = {
  /** Read cached status, or refresh it for the periodic check. A down source is a result, not a throw. */
  check(options?: {refresh?: boolean}): Promise<BalanceRead | undefined>
  assertCanPay(input: {
    bolt11: string
    payerWalletId?: string
    /** This process just created the invoice on this LNbits. Skip the admin-list lookup. */
    knownInternal?: boolean
    feeReserveMsat: () => Promise<number>
  }): Promise<LiquidityHold | undefined>
  /** Drop a hold after the pay succeeded. The cache already counts it as spent. */
  settle(hold: LiquidityHold): Promise<void>
  /** Put a hold back after LNbits refused the pay and this cache generation is still current. */
  release(hold: LiquidityHold): Promise<void>
  /**
   * The pay ended without a known result. Drop the hash so a retry can settle,
   * but leave the current cache reduced until the next balance read.
   */
  abandon(hold: LiquidityHold): Promise<void>
  /**
   * The invoice was already paid on a hold this cache had not marked spent.
   * Putting that amount back can leave the estimate high for the rest of the
   * cache window. Drop the hold and forget the estimate so the next check reads again.
   */
  invalidate(hold: LiquidityHold): Promise<void>
}

/**
 * Status codes LNbits returns before it calls the funding source.
 * 408 and 429 can come from a proxy after the pay was forwarded, so they do not count.
 */
const DEFINITE_LNBITS_REFUSAL = new Set([400, 401, 403, 404, 422])

/**
 * True only when LNbits finished the request and the payment did not leave.
 * A definite client refusal (400, 401, 403, 404, 422) is before pay.
 * A 520 counts only when its body says `failed`.
 * A 520 whose body is not `failed` may be a pending or successful payment:
 * the pay path abandons that hold instead of putting the amount back.
 * 408, 429, any other 4xx, a timeout, or a 5xx may still have spent the backend.
 */
export function payLeftBackendUnspent(error: unknown): boolean {
  if (error instanceof InvoiceAlreadyPaidError || error instanceof InsufficientFundsError) {
    return true
  }
  if (!(error instanceof HTTPError)) return false
  const status = error.response.statusCode
  if (DEFINITE_LNBITS_REFUSAL.has(status)) return true
  if (status !== 520) return false
  const body = error.response.body
  if (!body || typeof body !== 'object') return false
  return (body as {status?: unknown}).status === 'failed'
}

/** Already-paid can mean the spend landed. Releasing that hold inflates the cached balance. */
export function payAlreadyPaid(error: unknown): boolean {
  if (error instanceof InvoiceAlreadyPaidError) return true
  if (!(error instanceof HTTPError) || error.response.statusCode !== 520) return false
  const body = error.response.body
  if (!body || typeof body !== 'object') return false
  const detail = (body as {detail?: unknown}).detail
  return typeof detail === 'string' && detail.toLowerCase().includes('already paid')
}

/**
 * A confirmed down source pauses every LNbits pay. A healthy source with low balance pauses
 * only external payments; internal invoices remain ledger moves. Unreadable status stays fail-open.
 */
export function createOutgoingLiquidityGuard(deps: {
  classifyInvoice: (bolt11: string, payerWalletId?: string) => Promise<InvoiceOrigin>
  readBalance: () => Promise<BalanceRead>
  log?: AppLogger
  initialRead?: BalanceRead
  captureSourceState?: (properties: FundingSourceState) => void
  capturePaused?: (properties: {
    amount_msat: number
    fee_reserve_msat: number | null
    backend_balance_msat: number
  }) => void
  captureCheckFailed?: (properties: {reason: LiquidityCheckReason}) => void
  /** When false, classification cannot run. Startup already logged that; pays stay quiet. */
  hasBearer?: boolean
  now?: () => number
  ttlMs?: number
  failureTtlMs?: number
}): OutgoingLiquidityGuard {
  const now = deps.now ?? (() => Date.now())
  const hasBearer = deps.hasBearer !== false
  const ttlMs = deps.ttlMs ?? BACKEND_LIQUIDITY_CACHE_MS
  const failureTtlMs = deps.failureTtlMs ?? BACKEND_LIQUIDITY_FAILURE_CACHE_MS
  let generation = 0
  let cached: {balanceMsat: number; at: number; generation: number} | null = null
  let failedRead: {reason: LiquidityCheckReason; at: number} | null = null
  let downRead: {read: BalanceRead; at: number} | null = null
  let sourceDown = false
  let inFlight: Promise<BalanceRead> | null = null
  const outstanding = new Map<string, Reservation>()
  const lastFailureEventAt = new Map<string, number>()

  function noteFailure(reason: LiquidityCheckReason): void {
    const at = now()
    const previous = lastFailureEventAt.get(reason)
    if (previous !== undefined && at - previous < ttlMs) return
    lastFailureEventAt.set(reason, at)
    deps.log?.warn({reason}, 'Backend liquidity check failed; payment continues')
    try {
      deps.captureCheckFailed?.({reason})
    } catch {
      // Analytics must never decide whether the payment is attempted.
    }
  }

  function observe(read: BalanceRead): void {
    // An unreadable status is neither evidence of an outage nor of recovery.
    if (!read.ok && !read.down) return
    const down = !read.ok
    if (sourceDown === down) return
    sourceDown = down
    const properties: FundingSourceState = {
      state: down ? 'down' : 'up',
      reason: read.ok ? 'ok' : read.reason,
    }
    if (down) deps.log?.error(properties, 'LNbits funding source unavailable')
    else deps.log?.info(properties, 'LNbits funding source recovered')
    try {
      deps.captureSourceState?.(properties)
    } catch {
      // Analytics must never decide whether the payment is attempted.
    }
  }

  if (deps.initialRead) observe(deps.initialRead)

  function reservedMsat(): number {
    let sum = 0
    // A settled hold is already in the next server balance. Subtracting it again
    // keeps the cache short after the duplicate pay releases without restoring.
    for (const hold of outstanding.values()) if (!hold.spent) sum += hold.msat
    return sum
  }

  function freshBalance(): BalanceRead | undefined {
    const at = now()
    if (downRead && at - downRead.at < ttlMs) return downRead.read
    if (cached && at - cached.at < ttlMs) return {ok: true, balanceMsat: cached.balanceMsat}
    if (failedRead && at - failedRead.at < failureTtlMs) {
      return {ok: false, reason: failedRead.reason}
    }
    return undefined
  }

  async function balance(refresh = false): Promise<BalanceRead> {
    const fresh = refresh ? undefined : freshBalance()
    if (fresh) return fresh
    if (!inFlight) {
      inFlight = deps
        .readBalance()
        .then(read => {
          observe(read)
          downRead = null
          if (read.ok) {
            generation += 1
            // A fresh server balance does not include pays still in flight. Keep those holds.
            for (const hold of outstanding.values()) hold.generation = generation
            // Keep a negative remainder. Clamping here and adding a hold back later
            // invents balance that the server does not have.
            const available = read.balanceMsat - reservedMsat()
            cached = {balanceMsat: available, at: now(), generation}
            failedRead = null
            return {ok: true as const, balanceMsat: cached.balanceMsat}
          }
          cached = null
          if (read.down) {
            downRead = {read, at: now()}
            failedRead = null
          } else {
            failedRead = {reason: read.reason, at: now()}
          }
          return read
        })
        .finally(() => {
          inFlight = null
        })
    }
    return inFlight
  }

  function pause(
    amountMsat: number,
    feeReserveMsat: number | null,
    backendBalanceMsat: number,
  ): never {
    const properties = {
      amount_msat: amountMsat,
      fee_reserve_msat: feeReserveMsat,
      backend_balance_msat: backendBalanceMsat,
    }
    deps.log?.info(properties, 'Outgoing payment paused: backend liquidity')
    try {
      deps.capturePaused?.(properties)
    } catch {
      // Analytics must never decide whether the payment is attempted.
    }
    throw new SendPausedError({analytics: properties})
  }

  async function assertExternal(
    bolt11: string,
    feeReserveMsat: () => Promise<number>,
    payerWalletId: string | undefined,
    read: Exclude<BalanceRead, {down: true}>,
  ): Promise<LiquidityHold | undefined> {
    let amountMsat: number
    let paymentHash: string
    try {
      const decoded = decodeInvoice(bolt11)
      amountMsat = decoded.millisatoshi
      paymentHash = decoded.paymentHash.toLowerCase()
    } catch {
      noteFailure('invalid_invoice')
      return
    }
    if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0 || !paymentHash) {
      noteFailure('invalid_invoice')
      return
    }
    const walletId = payerWalletId ?? ''
    const key = reservationKey(walletId, paymentHash)
    // Same wallet and invoice are one reservation. Another wallet still has to be checked.
    const existing = outstanding.get(key)
    if (existing) {
      existing.refs += 1
      return {msat: existing.msat, generation: existing.generation, paymentHash, walletId}
    }

    if (!read.ok) {
      noteFailure(read.reason)
      return
    }

    // Compare against zero when the cache is negative. The stored remainder stays intact.
    const comparable = read.balanceMsat > 0 ? read.balanceMsat : 0
    if (comparable < amountMsat) {
      pause(amountMsat, null, read.balanceMsat)
    }

    let reserveMsat: number
    try {
      reserveMsat = await feeReserveMsat()
    } catch {
      noteFailure('fee_reserve')
      return
    }
    if (!Number.isSafeInteger(reserveMsat) || reserveMsat < 0) {
      noteFailure('fee_reserve')
      return
    }
    if (
      !backendCoversOutgoingPayment({
        balanceMsat: comparable,
        amountMsat,
        feeReserveMsat: reserveMsat,
      })
    ) {
      pause(amountMsat, reserveMsat, read.balanceMsat)
    }

    // Hold the amount against the current cache. A later re-read keeps this hold and
    // moves it onto the new generation, so a refused pay is added back onto that total.
    // A settled hold is marked spent and is not subtracted from the fresh server balance.
    if (!cached) return
    const needed = amountMsat + reserveMsat
    outstanding.set(key, {
      msat: needed,
      generation: cached.generation,
      paymentHash,
      walletId,
      refs: 1,
      restore: true,
      spent: false,
    })
    cached = {...cached, balanceMsat: cached.balanceMsat - needed}
    return {msat: needed, generation: cached.generation, paymentHash, walletId}
  }

  function finish(hold: LiquidityHold, kind: 'settle' | 'release' | 'abandon'): void {
    const key = reservationKey(hold.walletId, hold.paymentHash)
    const current = outstanding.get(key)
    if (!current) return
    // A success or an unknown result may have spent the backend. A later already-paid
    // refusal must not put that reservation back on the cache.
    if (kind === 'settle') current.spent = true
    if (kind !== 'release') current.restore = false
    current.refs -= 1
    if (current.refs > 0) return
    outstanding.delete(key)
    if (!current.restore) return
    if (!cached || cached.generation !== current.generation) return
    cached = {...cached, balanceMsat: cached.balanceMsat + current.msat}
  }

  let active: Promise<void> | null = null
  const soon: Array<() => Promise<unknown>> = []
  const checks: Array<() => Promise<unknown>> = []

  function drain(): void {
    if (active) return
    const run = soon.shift() ?? checks.shift()
    if (!run) return
    active = Promise.resolve()
      .then(run)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        active = null
        drain()
      })
  }

  function schedule<T>(task: () => Promise<T> | T, lane: 'soon' | 'check'): Promise<T> {
    const queued = new Promise<T>((resolve, reject) => {
      const jobs = lane === 'soon' ? soon : checks
      jobs.push(() => Promise.resolve().then(task).then(resolve, reject))
    })
    drain()
    return queued
  }

  async function check(options?: {refresh?: boolean}): Promise<BalanceRead | undefined> {
    if (!hasBearer) return
    return schedule(() => balance(options?.refresh), 'check')
  }

  return {
    check,
    async assertCanPay(input) {
      if (!hasBearer) return
      // Classification stays outside the queue so reservation completions retain priority.
      const origin = input.knownInternal
        ? 'internal'
        : await deps.classifyInvoice(input.bolt11, input.payerWalletId)
      // Internal pays do not reserve liquidity. A fresh status can decide availability
      // without waiting behind an external fee quote or a forced status refresh.
      if (origin === 'internal') {
        const fresh = freshBalance()
        if (fresh) {
          if (!fresh.ok && fresh.down) {
            throw new SendPausedError({analytics: {reason: fresh.reason}})
          }
          return
        }
      }
      return schedule(async () => {
        // Availability applies even to known internal invoices and failed classification.
        const read = await balance()
        if (!read.ok && read.down) {
          throw new SendPausedError({analytics: {reason: read.reason}})
        }
        if (origin === 'internal') return
        if (origin === 'unknown') {
          noteFailure('classify_failed')
          return
        }
        return assertExternal(input.bolt11, input.feeReserveMsat, input.payerWalletId, read)
      }, 'check')
    },
    settle(hold) {
      // Ahead of balance checks that have not started. Still after the check already in flight,
      // because both mutate the same cache.
      return schedule(() => {
        finish(hold, 'settle')
      }, 'soon')
    },
    release(hold) {
      return schedule(() => {
        finish(hold, 'release')
      }, 'soon')
    },
    abandon(hold) {
      return schedule(() => {
        finish(hold, 'abandon')
      }, 'soon')
    },
    invalidate(hold) {
      return schedule(() => {
        finish(hold, 'abandon')
        cached = null
        failedRead = null
      }, 'soon')
    },
  }
}

type Reservation = LiquidityHold & {refs: number; restore: boolean; spent: boolean}

function reservationKey(walletId: string, paymentHash: string): string {
  return `${walletId}\n${paymentHash}`
}

/** One startup sample. A thrown read must not take the process down. */
export async function probeFundingSource(input: {
  hasBearer: boolean
  read: () => Promise<BalanceRead>
  probeClassify: () => Promise<boolean>
}): Promise<LiquidityMode> {
  if (!input.hasBearer) {
    return {mode: 'disabled', reason: 'missing_bearer', classify: 'missing_bearer'}
  }
  let classify: ClassifyProbe = 'failed'
  try {
    if (await input.probeClassify()) classify = 'ok'
  } catch {
    classify = 'failed'
  }
  try {
    const read = await input.read()
    if (!read.ok && read.down) return {mode: 'down', reason: read.reason, classify}
    // NWC without get_balance returns 0 and an empty error. Keep pausing on a real zero,
    // but say so on the startup event: the only off switch is BACKEND_LIQUIDITY_GUARD=off.
    if (read.ok && read.balanceMsat === 0) {
      return {
        mode: classify === 'ok' ? 'active' : 'degraded',
        reason: 'zero_balance',
        classify,
      }
    }
    if (read.ok && classify === 'ok') return {mode: 'active', reason: 'ok', classify}
    if (read.ok) return {mode: 'degraded', reason: 'ok', classify}
    return {mode: 'disabled', reason: read.reason, classify}
  } catch {
    return {mode: 'disabled', reason: 'check_failed', classify}
  }
}
