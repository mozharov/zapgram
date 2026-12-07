import {describe, expect, test} from 'bun:test'
import {Writable} from 'node:stream'
import {InsufficientFundsError} from '@core/errors/insufficient-funds.js'
import {InvoiceAlreadyPaidError} from '@core/errors/invoice-already-paid.js'
import {SendPausedError} from '@core/errors/send-paused.js'
import {decodeInvoice} from '@core/lightning/decode-invoice.js'
import got, {HTTPError, RequestError} from 'got'
import {mintInvoice} from '../../../test/e2e/fakes/bolt11.js'
import {createLogger} from '../logger.js'
import {interpretFundingSourceStatus} from './master-wallet.js'
import type {BalanceRead, InvoiceOrigin, LiquidityCheckReason} from './outgoing-liquidity.js'
import {
  BACKEND_LIQUIDITY_CHECK_FAILED,
  createOutgoingLiquidityGuard,
  payAlreadyPaid,
  payLeftBackendUnspent,
  probeFundingSource,
  SEND_PAUSED_NO_BACKEND_LIQUIDITY,
} from './outgoing-liquidity.js'

function held(msat: number, generation: number, bolt11: string, walletId = '') {
  return {
    msat,
    generation,
    paymentHash: decodeInvoice(bolt11).paymentHash.toLowerCase(),
    walletId,
  }
}

const invoice = mintInvoice({sats: 21, description: 'liquidity'})
const second = mintInvoice({sats: 21, description: 'second'})

function guard(input: {
  origin?: InvoiceOrigin
  read?: () => Promise<BalanceRead>
  fee?: () => Promise<number>
  now?: () => number
  ttlMs?: number
  failureTtlMs?: number
}) {
  const failed: LiquidityCheckReason[] = []
  const paused: unknown[] = []
  let clock = 1_000
  const liquidity = createOutgoingLiquidityGuard({
    classifyInvoice: async () => input.origin ?? 'external',
    readBalance: input.read ?? (async () => ({ok: true, balanceMsat: 100_000})),
    captureCheckFailed: event => {
      failed.push(event.reason)
    },
    capturePaused: event => {
      paused.push(event)
    },
    now: input.now ?? (() => clock),
    ttlMs: input.ttlMs ?? 45_000,
    failureTtlMs: input.failureTtlMs,
  })
  return {
    liquidity,
    failed,
    paused,
    advance(ms: number) {
      clock += ms
    },
    pay: (bolt11 = invoice.bolt11) =>
      liquidity.assertCanPay({
        bolt11,
        feeReserveMsat: input.fee ?? (async () => 2_000),
      }),
  }
}

describe('createOutgoingLiquidityGuard', () => {
  for (const read of [
    {ok: true, balanceMsat: 0},
    {ok: false, down: true, reason: 'void_wallet'},
    {ok: false, reason: 'timeout'},
  ] satisfies BalanceRead[]) {
    for (const knownInternal of [true, false]) {
      test(`internal payment does not wait for a hung balance read with fresh ${JSON.stringify(read)} cache (known=${knownInternal})`, async () => {
        let release!: (read: BalanceRead) => void
        let started!: () => void
        const reading = new Promise<void>(resolve => {
          started = resolve
        })
        const hung = new Promise<BalanceRead>(resolve => {
          release = resolve
        })
        let reads = 0
        const liquidity = createOutgoingLiquidityGuard({
          classifyInvoice: async () => 'internal',
          readBalance: () => {
            reads += 1
            if (reads === 1) return Promise.resolve(read)
            started()
            return hung
          },
        })
        await liquidity.check()
        const refresh = liquidity.check({refresh: true})
        await reading
        try {
          const pay = liquidity.assertCanPay({
            bolt11: invoice.bolt11,
            knownInternal,
            feeReserveMsat: async () => {
              throw new Error('must not quote internal payments')
            },
          })
          // Bound the regression without leaving a hung refresh behind after a failure.
          const result = await Promise.race([
            pay.then(
              () => 'allowed',
              error => error,
            ),
            Bun.sleep(100).then(() => 'waiting'),
          ])
          if (!read.ok && read.down) expect(result).toBeInstanceOf(SendPausedError)
          else expect(result).toBe('allowed')
          expect(reads).toBe(2)
        } finally {
          release(read)
          await refresh
        }
      })
    }
  }

  test('an internal invoice checks availability but ignores a healthy zero balance', async () => {
    let reads = 0
    const {pay} = guard({
      origin: 'internal',
      read: async () => {
        reads += 1
        return {ok: true, balanceMsat: 0}
      },
    })

    await expect(pay()).resolves.toBeUndefined()
    expect(reads).toBe(1)
  })

  test('zero backend balance pauses an external payment without the fee lookup', async () => {
    let feeReads = 0
    const {pay, paused} = guard({
      read: async () => ({ok: true, balanceMsat: 0}),
      fee: async () => {
        feeReads += 1
        return 2_000
      },
    })

    await expect(pay()).rejects.toBeInstanceOf(SendPausedError)
    expect(feeReads).toBe(0)
    expect(paused).toEqual([{amount_msat: 21_000, fee_reserve_msat: null, backend_balance_msat: 0}])
  })

  test('enough balance plus the fee reserve lets the external payment proceed', async () => {
    const {pay} = guard({read: async () => ({ok: true, balanceMsat: 23_000})})
    await expect(pay()).resolves.toEqual(held(23_000, 1, invoice.bolt11))
  })

  test('one millisatoshi under amount plus reserve pauses', async () => {
    const {pay} = guard({read: async () => ({ok: true, balanceMsat: 22_999})})
    await expect(pay()).rejects.toBeInstanceOf(SendPausedError)
  })

  test('a status error does not pause the external payment', async () => {
    const reasons = [
      'http_error',
      'timeout',
      'unauthorized',
      'not_found',
      'balance_missing',
      'invalid_response',
    ] as const
    for (const reason of reasons) {
      const {pay, failed, paused} = guard({read: async () => ({ok: false, reason})})
      await expect(pay()).resolves.toBeUndefined()
      expect(paused).toEqual([])
      expect(failed).toEqual([reason])
    }
  })

  test('a failed fee-reserve read does not pause when the balance covers the invoice', async () => {
    const {pay, failed} = guard({
      read: async () => ({ok: true, balanceMsat: 1_000_000}),
      fee: async () => {
        throw new Error('fee reserve down')
      },
    })
    await expect(pay()).resolves.toBeUndefined()
    expect(failed).toEqual(['fee_reserve'])
  })

  test('an unknown origin does not pause', async () => {
    const {pay, failed} = guard({origin: 'unknown'})
    await expect(pay()).resolves.toBeUndefined()
    expect(failed).toEqual(['classify_failed'])
  })

  test('a check-failed event is not repeated inside the window', async () => {
    const {pay, failed, advance} = guard({
      read: async () => ({ok: false, reason: 'http_error'}),
    })
    await pay()
    await pay()
    expect(failed).toEqual(['http_error'])
    advance(45_000)
    await pay()
    expect(failed).toEqual(['http_error', 'http_error'])
  })

  test('an approved external payment reduces the cached balance for the next one', async () => {
    const {pay, liquidity} = guard({
      read: async () => ({ok: true, balanceMsat: 30_000}),
    })
    const hold = await pay()
    await expect(
      liquidity.assertCanPay({
        bolt11: second.bolt11,
        feeReserveMsat: async () => 2_000,
      }),
    ).rejects.toBeInstanceOf(SendPausedError)
    if (!hold) throw new Error('Expected a liquidity hold')
    await liquidity.release(hold)
    await expect(
      liquidity.assertCanPay({
        bolt11: second.bolt11,
        feeReserveMsat: async () => 2_000,
      }),
    ).resolves.toEqual(held(23_000, 1, second.bolt11))
  })

  test('a failed balance read is reused for a few seconds and then tried again', async () => {
    let reads = 0
    const {pay, advance} = guard({
      read: async () => {
        reads += 1
        return {ok: false, reason: 'timeout'}
      },
      failureTtlMs: 5_000,
    })
    await pay()
    await pay()
    expect(reads).toBe(1)
    advance(5_000)
    await pay()
    expect(reads).toBe(2)
  })

  test('an internal payment stays fail-open on an unreadable status', async () => {
    const {pay} = guard({origin: 'internal', read: async () => ({ok: false, reason: 'timeout'})})
    await expect(pay()).resolves.toBeUndefined()
  })

  test('a successful balance is reused until the cache window passes', async () => {
    let reads = 0
    const {pay, advance} = guard({
      read: async () => {
        reads += 1
        return {ok: true, balanceMsat: 100_000}
      },
    })
    const third = mintInvoice({sats: 21, description: 'third'})
    await pay()
    await pay(second.bolt11)
    expect(reads).toBe(1)
    advance(45_000)
    await pay(third.bolt11)
    expect(reads).toBe(2)
  })

  test('another wallet paying the same invoice is checked against the balance', async () => {
    const {liquidity} = guard({read: async () => ({ok: true, balanceMsat: 23_000})})
    await expect(
      liquidity.assertCanPay({
        bolt11: invoice.bolt11,
        payerWalletId: 'wallet-a',
        feeReserveMsat: async () => 2_000,
      }),
    ).resolves.toEqual(held(23_000, 1, invoice.bolt11, 'wallet-a'))
    await expect(
      liquidity.assertCanPay({
        bolt11: invoice.bolt11,
        payerWalletId: 'wallet-b',
        feeReserveMsat: async () => 2_000,
      }),
    ).rejects.toBeInstanceOf(SendPausedError)
  })

  test('a shared reservation stays until the last live pay of that wallet and invoice ends', async () => {
    const {liquidity} = guard({read: async () => ({ok: true, balanceMsat: 23_000})})
    const [first, secondPay] = await Promise.all([
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
    ])
    if (!first || !secondPay) throw new Error('Expected both live pays to share a hold')
    await liquidity.release(first)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
    await liquidity.release(secondPay)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).resolves.toEqual(held(23_000, 1, second.bolt11))
  })

  test('a settled shared hold is not subtracted again after the balance is reread', async () => {
    let balance = 46_000
    const {liquidity, advance} = guard({
      read: async () => ({ok: true, balanceMsat: balance}),
      ttlMs: 1_000,
    })
    const [first, secondPay] = await Promise.all([
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
    ])
    if (!first || !secondPay) throw new Error('Expected both live pays to share a hold')
    await liquidity.settle(first)
    balance = 23_000
    advance(1_000)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).resolves.toEqual(held(23_000, 2, second.bolt11))
    await liquidity.release(secondPay)
    const third = mintInvoice({sats: 21, description: 'third-after-release'})
    await expect(
      liquidity.assertCanPay({bolt11: third.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
  })

  test('a settled pay keeps the reservation when the duplicate is already paid', async () => {
    const {liquidity} = guard({read: async () => ({ok: true, balanceMsat: 23_000})})
    const [first, secondPay] = await Promise.all([
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
      liquidity.assertCanPay({bolt11: invoice.bolt11, feeReserveMsat: async () => 2_000}),
    ])
    if (!first || !secondPay) throw new Error('Expected both live pays to share a hold')
    await liquidity.settle(first)
    await liquidity.release(secondPay)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
  })

  test('a released hold does not inflate a clamped remainder', async () => {
    let balance = 30_000
    const {pay, liquidity, advance} = guard({
      read: async () => ({ok: true, balanceMsat: balance}),
      ttlMs: 1_000,
    })
    const hold = await pay()
    if (!hold) throw new Error('Expected a liquidity hold')
    balance = 0
    advance(1_000)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
    await liquidity.release(hold)
    const tiny = mintInvoice({sats: 1, description: 'tiny'})
    await expect(
      liquidity.assertCanPay({bolt11: tiny.bolt11, feeReserveMsat: async () => 0}),
    ).rejects.toBeInstanceOf(SendPausedError)
  })

  test('a timed-out hold is not subtracted again after the balance is reread', async () => {
    const {pay, liquidity, advance} = guard({
      read: async () => ({ok: true, balanceMsat: 30_000}),
      ttlMs: 1_000,
    })
    const hold = await pay()
    if (!hold) throw new Error('Expected a liquidity hold')
    await liquidity.abandon(hold)
    advance(1_000)
    await expect(pay()).resolves.toEqual(held(23_000, 2, invoice.bolt11))
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
  })

  for (const kind of ['settle', 'release', 'abandon'] as const) {
    test(`${kind} does not wait behind a balance check that has not started`, async () => {
      let reads = 0
      let releaseSecond: () => void = () => undefined
      const secondRead = new Promise<void>(resolve => {
        releaseSecond = resolve
      })
      let markSecondStarted: () => void = () => undefined
      const secondStarted = new Promise<void>(resolve => {
        markSecondStarted = resolve
      })
      let releaseThird: (origin: InvoiceOrigin) => void = () => undefined
      const order: string[] = []
      const third = mintInvoice({sats: 5, description: `third-${kind}`})
      const liquidity = createOutgoingLiquidityGuard({
        ttlMs: 0,
        classifyInvoice: bolt11 => {
          if (bolt11 !== third.bolt11) return Promise.resolve('external')
          return new Promise(resolve => {
            releaseThird = resolve
          })
        },
        readBalance: async () => {
          reads += 1
          if (reads === 1) return {ok: true, balanceMsat: 100_000}
          if (reads === 2) {
            markSecondStarted()
            await secondRead
            return {ok: true, balanceMsat: 100_000}
          }
          order.push('read3')
          return {ok: true, balanceMsat: 100_000}
        },
      })
      const hold = await liquidity.assertCanPay({
        bolt11: invoice.bolt11,
        feeReserveMsat: async () => 2_000,
      })
      if (!hold) throw new Error('Expected a hold')
      const pendingSecond = liquidity.assertCanPay({
        bolt11: second.bolt11,
        feeReserveMsat: async () => 2_000,
      })
      await secondStarted
      const pendingThird = liquidity.assertCanPay({
        bolt11: third.bolt11,
        feeReserveMsat: async () => 2_000,
      })
      // Classification of the third check is outside the queue. Wait until that check
      // is actually queued, or a single FIFO queue would also run settle first.
      releaseThird('external')
      await Promise.resolve()
      const finishing = liquidity[kind](hold).then(() => {
        order.push(kind)
      })
      releaseSecond()
      await finishing
      await pendingSecond
      await pendingThird
      expect(order[0]).toBe(kind)
      expect(order).toContain('read3')
    })
  }

  test('knownInternal checks availability without classification', async () => {
    let classified = 0
    let reads = 0
    const liquidity = createOutgoingLiquidityGuard({
      classifyInvoice: async () => {
        classified += 1
        return 'external'
      },
      readBalance: async () => {
        reads += 1
        return {ok: true, balanceMsat: 0}
      },
    })
    await expect(
      liquidity.assertCanPay({
        bolt11: invoice.bolt11,
        knownInternal: true,
        feeReserveMsat: async () => 2_000,
      }),
    ).resolves.toBeUndefined()
    expect(classified).toBe(0)
    expect(reads).toBe(1)
  })

  test('an already-paid new hold forgets the cached balance instead of restoring it', async () => {
    let balance = 50_000
    let reads = 0
    const {liquidity} = guard({
      read: async () => {
        reads += 1
        return {ok: true, balanceMsat: balance}
      },
    })
    const hold = await liquidity.assertCanPay({
      bolt11: invoice.bolt11,
      feeReserveMsat: async () => 2_000,
    })
    if (!hold) throw new Error('Expected a hold')
    expect(reads).toBe(1)
    // The server total already includes the spend. Putting the hold back would show 50_000.
    balance = 27_000
    await liquidity.invalidate(hold)
    const larger = mintInvoice({sats: 30, description: 'after already paid'})
    await expect(
      liquidity.assertCanPay({bolt11: larger.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
    expect(reads).toBe(2)
  })

  test('no bearer does not classify or warn', async () => {
    let classified = 0
    const failed: string[] = []
    const liquidity = createOutgoingLiquidityGuard({
      hasBearer: false,
      classifyInvoice: async () => {
        classified += 1
        return 'unknown'
      },
      readBalance: async () => ({ok: true, balanceMsat: 0}),
      captureCheckFailed: event => {
        failed.push(event.reason)
      },
    })
    await liquidity.assertCanPay({
      bolt11: invoice.bolt11,
      feeReserveMsat: async () => 2_000,
    })
    await liquidity.assertCanPay({
      bolt11: second.bolt11,
      knownInternal: true,
      feeReserveMsat: async () => 2_000,
    })
    expect(classified).toBe(0)
    expect(failed).toEqual([])
  })

  test('a balance reread keeps an unfinished hold', async () => {
    let balance = 30_000
    const {pay, liquidity, advance} = guard({
      read: async () => ({ok: true, balanceMsat: balance}),
      ttlMs: 1_000,
    })
    const hold = await pay()
    if (!hold) throw new Error('Expected a liquidity hold')
    advance(1_000)
    await expect(
      liquidity.assertCanPay({bolt11: second.bolt11, feeReserveMsat: async () => 2_000}),
    ).rejects.toBeInstanceOf(SendPausedError)
    balance = 7_000
    await liquidity.settle(hold)
    advance(1_000)
    await expect(
      liquidity.assertCanPay({
        bolt11: mintInvoice({sats: 5, description: 'after settle'}).bolt11,
        feeReserveMsat: async () => 2_000,
      }),
    ).resolves.toEqual(expect.objectContaining({msat: 7_000, generation: 3}))
  })
})

describe('probeFundingSource', () => {
  test('no bearer disables the check without reading', async () => {
    let reads = 0
    const mode = await probeFundingSource({
      hasBearer: false,
      read: async () => {
        reads += 1
        return {ok: true, balanceMsat: 1}
      },
      probeClassify: async () => {
        throw new Error('should not classify')
      },
    })
    expect(mode).toEqual({mode: 'disabled', reason: 'missing_bearer', classify: 'missing_bearer'})
    expect(reads).toBe(0)
  })

  test('a zero balance with no error stays active and is named on the startup reason', async () => {
    const mode = await probeFundingSource({
      hasBearer: true,
      read: async () => ({ok: true, balanceMsat: 0}),
      probeClassify: async () => true,
    })
    expect(mode).toEqual({mode: 'active', reason: 'zero_balance', classify: 'ok'})
  })

  test('a readable balance is active', async () => {
    const mode = await probeFundingSource({
      hasBearer: true,
      read: async () => ({ok: true, balanceMsat: 5}),
      probeClassify: async () => true,
    })
    expect(mode).toEqual({mode: 'active', reason: 'ok', classify: 'ok'})
  })

  test('a failed classification probe is reported without throwing', async () => {
    const mode = await probeFundingSource({
      hasBearer: true,
      read: async () => ({ok: true, balanceMsat: 5}),
      probeClassify: async () => false,
    })
    expect(mode).toEqual({mode: 'degraded', reason: 'ok', classify: 'failed'})
  })

  test('an unreadable balance disables without throwing', async () => {
    const hidden = await probeFundingSource({
      hasBearer: true,
      read: async () => ({ok: false, reason: 'balance_missing'}),
      probeClassify: async () => true,
    })
    expect(hidden).toEqual({mode: 'disabled', reason: 'balance_missing', classify: 'ok'})
    const crashed = await probeFundingSource({
      hasBearer: true,
      read: async () => {
        throw new Error('down')
      },
      probeClassify: async () => {
        throw new Error('list down')
      },
    })
    expect(crashed).toEqual({mode: 'disabled', reason: 'check_failed', classify: 'failed'})
  })
})

describe('payLeftBackendUnspent', () => {
  test('a hold comes back only when LNbits refused the payment', async () => {
    expect(payLeftBackendUnspent(new InvoiceAlreadyPaidError())).toBe(true)
    expect(payAlreadyPaid(new InvoiceAlreadyPaidError())).toBe(true)
    expect(payAlreadyPaid(new InsufficientFundsError())).toBe(false)
    expect(payLeftBackendUnspent(new InsufficientFundsError())).toBe(true)
    expect(payLeftBackendUnspent(new Error('socket hang up'))).toBe(false)

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/520failed') {
          return Response.json({status: 'failed', detail: 'nope'}, {status: 520})
        }
        if (path === '/520open') return Response.json({status: 'pending'}, {status: 520})
        const status = Number(path.slice(1))
        return new Response('no', {status})
      },
    })
    try {
      const refused = await got(`http://127.0.0.1:${server.port}/400`, {
        retry: {limit: 0},
        throwHttpErrors: true,
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      const failed = await got(`http://127.0.0.1:${server.port}/520failed`, {
        retry: {limit: 0},
        throwHttpErrors: true,
        responseType: 'json',
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      const open = await got(`http://127.0.0.1:${server.port}/520open`, {
        retry: {limit: 0},
        throwHttpErrors: true,
        responseType: 'json',
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      const crashed = await got(`http://127.0.0.1:${server.port}/500`, {
        retry: {limit: 0},
        throwHttpErrors: true,
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(HTTPError)
      expect(failed).toBeInstanceOf(HTTPError)
      expect(crashed).toBeInstanceOf(HTTPError)
      const timeout = await got(`http://127.0.0.1:${server.port}/408`, {
        retry: {limit: 0},
        throwHttpErrors: true,
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      const limited = await got(`http://127.0.0.1:${server.port}/429`, {
        retry: {limit: 0},
        throwHttpErrors: true,
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(payLeftBackendUnspent(refused)).toBe(true)
      expect(payLeftBackendUnspent(failed)).toBe(true)
      expect(payLeftBackendUnspent(open)).toBe(false)
      expect(payLeftBackendUnspent(crashed)).toBe(false)
      expect(payLeftBackendUnspent(timeout)).toBe(false)
      expect(payLeftBackendUnspent(limited)).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('a timed-out pay leaves the hold in place', async () => {
    const hung = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Promise(() => undefined)
      },
    })
    try {
      const timedOut = await got(`http://127.0.0.1:${hung.port}/`, {
        retry: {limit: 0},
        timeout: {request: 50},
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      // got reports this abort as TimeoutError locally and ReadError (ECONNRESET) on CI.
      // Both extend RequestError and neither is an HTTP refusal.
      expect(timedOut).toBeInstanceOf(RequestError)
      expect(timedOut).not.toBeInstanceOf(HTTPError)
      expect(payLeftBackendUnspent(timedOut)).toBe(false)
    } finally {
      hung.stop(true)
    }
  })
})

test('a non-string funding source error is not treated as a healthy balance', () => {
  expect(
    interpretFundingSourceStatus({
      funding_source_balance_msat: 5,
      funding_source_error: {detail: 'nwc'},
    }),
  ).toEqual({ok: false, down: true, reason: 'funding_source_error'})
  expect(
    interpretFundingSourceStatus({funding_source_balance_msat: 5, funding_source_error: ''}),
  ).toEqual({ok: true, balanceMsat: 5})
  expect(
    interpretFundingSourceStatus({funding_source_balance_msat: 5, funding_source_error: null}),
  ).toEqual({ok: true, balanceMsat: 5})
})

test('a pause log does not include the invoice', async () => {
  const lines: string[] = []
  const log = createLogger(
    {LOG_LEVEL: 'info', NODE_ENV: 'test'},
    new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk))
        callback()
      },
    }),
  )
  const liquidity = createOutgoingLiquidityGuard({
    classifyInvoice: async () => 'external',
    readBalance: async () => ({ok: true, balanceMsat: 0}),
    log,
  })
  await expect(
    liquidity.assertCanPay({
      bolt11: invoice.bolt11,
      feeReserveMsat: async () => 2_000,
    }),
  ).rejects.toBeInstanceOf(SendPausedError)
  const text = lines.join('\n')
  expect(text).toContain('Outgoing payment paused')
  expect(text).not.toContain(invoice.bolt11)
  expect(text).not.toContain('payment_request')
})

test('event names stay stable', () => {
  expect(SEND_PAUSED_NO_BACKEND_LIQUIDITY).toBe('send_paused_no_backend_liquidity')
  expect(BACKEND_LIQUIDITY_CHECK_FAILED).toBe('backend_liquidity_check_failed')
})

for (const reason of ['void_wallet', 'funding_source_error'] as const) {
  test(`${reason} is down even without invoice classification`, async () => {
    const mode = await probeFundingSource({
      hasBearer: true,
      read: async () => ({ok: false, down: true, reason}),
      probeClassify: async () => false,
    })
    expect(mode).toEqual({mode: 'down', reason, classify: 'failed'})
    for (const origin of ['internal', 'external', 'unknown'] as const) {
      const {pay, failed, paused} = guard({
        origin,
        read: async () => ({ok: false, down: true, reason}),
      })
      await expect(pay()).rejects.toBeInstanceOf(SendPausedError)
      expect(failed).toEqual([])
      expect(paused).toEqual([])
    }
  })
}

test('status distinguishes VoidWallet from unreadable status', () => {
  expect(
    interpretFundingSourceStatus({funding_source: 'VoidWallet', funding_source_balance_msat: 0}),
  ).toEqual({ok: false, down: true, reason: 'void_wallet'})
  // Missing balance/error must not hide a confirmed VoidWallet.
  expect(interpretFundingSourceStatus({funding_source: 'VoidWallet'})).toEqual({
    ok: false,
    down: true,
    reason: 'void_wallet',
  })
  for (const funding_source of [null, '']) {
    for (const funding_source_balance_msat of [undefined, 0, 100_000]) {
      expect(interpretFundingSourceStatus({funding_source, funding_source_balance_msat})).toEqual({
        ok: false,
        reason: 'invalid_response',
      })
    }
    expect(
      interpretFundingSourceStatus({funding_source, funding_source_error: 'unavailable'}),
    ).toEqual({ok: false, down: true, reason: 'funding_source_error'})
  }
  expect(interpretFundingSourceStatus({server_time: 123})).toEqual({
    ok: false,
    reason: 'balance_missing',
  })
  expect(
    interpretFundingSourceStatus({funding_source: 'NWCWallet', funding_source_balance_msat: 0}),
  ).toEqual({ok: true, balanceMsat: 0})
})

test('down state uses a short cache and records only entry and confirmed recovery', async () => {
  let clock = 0
  let read: BalanceRead = {ok: false, down: true, reason: 'void_wallet'}
  let reads = 0
  const states: unknown[] = []
  const lines: string[] = []
  const liquidity = createOutgoingLiquidityGuard({
    classifyInvoice: async () => {
      throw new Error('must not classify known internal invoices')
    },
    readBalance: async () => {
      reads += 1
      return read
    },
    initialRead: read,
    captureSourceState: event => {
      states.push(event)
    },
    now: () => clock,
    log: createLogger(
      {LOG_LEVEL: 'info', NODE_ENV: 'test'},
      new Writable({
        write(chunk, _encoding, callback) {
          lines.push(String(chunk))
          callback()
        },
      }),
    ),
  })
  const pay = () =>
    liquidity.assertCanPay({
      bolt11: invoice.bolt11,
      knownInternal: true,
      feeReserveMsat: async () => {
        throw new Error('must not quote')
      },
    })
  await expect(pay()).rejects.toBeInstanceOf(SendPausedError)
  await liquidity.check()
  await expect(pay()).rejects.toBeInstanceOf(SendPausedError)
  expect(reads).toBe(1)
  clock += 45_000
  await liquidity.check()
  expect(reads).toBe(2)
  expect(states).toEqual([{state: 'down', reason: 'void_wallet'}])
  read = {ok: false, reason: 'timeout'}
  clock += 45_000
  await expect(pay()).resolves.toBeUndefined() // Unreadable remains fail-open, including after down.
  expect(states).toHaveLength(1) // No false recovery from an unreadable status.
  read = {ok: true, balanceMsat: 0}
  clock += 5_000
  await expect(pay()).resolves.toBeUndefined()
  await liquidity.check()
  expect(states).toEqual([
    {state: 'down', reason: 'void_wallet'},
    {state: 'up', reason: 'ok'},
  ])
  const logs = lines.map(line => JSON.parse(line))
  expect(logs.filter(line => line.msg === 'LNbits funding source unavailable')).toEqual([
    expect.objectContaining({level: 'error', reason: 'void_wallet'}),
  ])
  expect(logs.filter(line => line.msg === 'LNbits funding source recovered')).toEqual([
    expect.objectContaining({level: 'info', reason: 'ok'}),
  ])
})

test('source-state analytics cannot prevent outage enforcement or recovery', async () => {
  let read: BalanceRead = {ok: false, down: true, reason: 'void_wallet'}
  const liquidity = createOutgoingLiquidityGuard({
    classifyInvoice: async () => 'internal',
    readBalance: async () => read,
    captureSourceState: () => {
      throw new Error('analytics unavailable')
    },
    ttlMs: 0,
  })
  const input = {bolt11: invoice.bolt11, feeReserveMsat: async () => 0}
  await expect(liquidity.assertCanPay(input)).rejects.toBeInstanceOf(SendPausedError)
  read = {ok: true, balanceMsat: 0}
  await expect(liquidity.assertCanPay(input)).resolves.toBeUndefined()
})
