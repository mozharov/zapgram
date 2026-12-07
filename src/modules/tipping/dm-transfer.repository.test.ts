import {expect, test} from 'bun:test'
import {dmTransfersTable} from '@infra/db/schema.js'
import {createDmTransferRepository} from '@modules/tipping/dm-transfer.repository.js'
import {createUserRepository} from '@modules/users/repository.js'
import {createTestDb} from '@test/helpers/db.js'

test('abandonIfPhase and saveInvoice only move a row from the phase they name', async () => {
  const db = createTestDb()
  const users = createUserRepository(db)
  await users.getOrCreate({id: 1, languageCode: 'en'})
  await users.getOrCreate({id: 2, languageCode: 'en'})
  const transfers = createDmTransferRepository(db)

  const accepted = await transfers.reserve({
    id: 'accepted',
    fromUserId: 1,
    toUserId: 2,
    sats: 10,
    rail: 'internal',
  })
  await transfers.saveInvoice(accepted.id, null, {hash: 'hash', bolt11: 'bolt'})
  await transfers.markPhase(accepted.id, 'pay_unknown', 'invoice_saved')
  await transfers.markProviderAccepted(accepted.id, 'hash')
  await transfers.abandonIfPhase(accepted.id, 'pay_unknown')
  expect((await transfers.get(accepted.id)).phase).toBe('provider_accepted')

  const abandoned = await transfers.reserve({
    id: 'abandoned',
    fromUserId: 1,
    toUserId: 2,
    sats: 10,
    rail: 'internal',
  })
  await transfers.abandonIfPhase(abandoned.id, 'reserved')
  const revived = await transfers.saveInvoice(abandoned.id, null, {hash: 'other', bolt11: 'other'})
  expect(revived).toBeUndefined()
  expect((await transfers.get(abandoned.id)).phase).toBe('abandoned')
  expect((await transfers.get(abandoned.id)).invoiceHash).toBeNull()
  expect(await transfers.markSettled(abandoned.id)).toBe(false)
  expect((await transfers.get(abandoned.id)).phase).toBe('abandoned')
})

test('markNeedsReview cannot move a reserved, accepted or settled DM transfer', async () => {
  const db = createTestDb()
  const users = createUserRepository(db)
  await users.getOrCreate({id: 1, languageCode: 'en'})
  await users.getOrCreate({id: 2, languageCode: 'en'})
  const transfers = createDmTransferRepository(db)
  await transfers.reserve({id: 'guard', fromUserId: 1, toUserId: 2, sats: 10, rail: 'internal'})
  expect(await transfers.markNeedsReview('guard')).toBe(false)
  await transfers.saveInvoice('guard', null, {hash: 'hash', bolt11: 'bolt'})
  await transfers.markPhase('guard', 'pay_unknown', 'invoice_saved')
  await transfers.markProviderAccepted('guard', 'hash')
  expect(await transfers.markNeedsReview('guard')).toBe(false)
  await transfers.markSettled('guard')
  expect(await transfers.markNeedsReview('guard')).toBe(false)
  expect((await transfers.get('guard')).phase).toBe('settled')
})

test('notice and sender recovery precede 400 older fee-only rows in the bounded batch', async () => {
  const db = createTestDb()
  const users = createUserRepository(db)
  await users.getOrCreate({id: 1, languageCode: 'en'})
  await users.getOrCreate({id: 2, languageCode: 'en'})
  const transfers = createDmTransferRepository(db)
  const base = {
    fromUserId: 1,
    toUserId: 2,
    sats: 10,
    status: 'settled' as const,
    phase: 'settled' as const,
    noticeSent: true,
    senderNotified: true,
  }
  await db.insert(dmTransfersTable).values(
    Array.from({length: 400}, (_, index) => ({
      ...base,
      id: `fee-${index}`,
      feeHash: `fee-hash-${index}`,
      createdAt: new Date(1_000),
    })),
  )
  await db.insert(dmTransfersTable).values([
    {...base, id: 'notice', noticeSent: false, createdAt: new Date(2_000)},
    {...base, id: 'sender', senderNotified: false, createdAt: new Date(3_000)},
  ])
  expect((await transfers.listActionable(2, 0)).map(row => row.id)).toEqual(['notice', 'sender'])
  expect(await transfers.listActionable(400, 0)).toHaveLength(400)
})

test('a fee pay claim fences workers and retains ambiguity across a crash or a pause', async () => {
  const db = createTestDb()
  const users = createUserRepository(db)
  await users.getOrCreate({id: 1, languageCode: 'en'})
  await users.getOrCreate({id: 2, languageCode: 'en'})
  const transfers = createDmTransferRepository(db)
  await transfers.reserve({id: 'fee', fromUserId: 1, toUserId: 2, sats: 10, rail: 'internal'})
  await transfers.markSettled('fee')
  const row = await transfers.saveFeeInvoice('fee', {hash: 'hash', bolt11: 'bolt', amountSats: 1})
  if (!row) throw new Error('Expected fee invoice')
  const now = new Date()
  const [winner, loser] = await Promise.all([
    transfers.claimFeePay(row, now, 60_000),
    transfers.claimFeePay(row, now, 60_000),
  ])
  expect(winner).toMatchObject({feePayAttempted: true, feePayAttempts: 1})
  expect(loser).toBeUndefined()
  if (!winner) throw new Error('Expected pay claim')
  // After restart the marker still prevents a pending retry, even once the lease expires.
  const restarted = createDmTransferRepository(db)
  expect(await restarted.get('fee')).toMatchObject({feePayAttempted: true, feePayAttempts: 1})
  expect(await restarted.claimFeePay(winner, now, 60_000)).toBeUndefined()
  await transfers.finishFeePay(winner, true)
  const paused = await restarted.get('fee')
  expect(paused).toMatchObject({feePayAttempted: false, feePayAttempts: 0})
  const retried = await restarted.claimFeePay(paused, now, 60_000)
  if (!retried) throw new Error('Expected retry claim')
  await restarted.finishFeePay(retried, false)
  expect(await transfers.get('fee')).toMatchObject({
    feePayAttempted: true,
    feePayAttempts: 1,
    feePayClaimExpiresAt: null,
  })
})
