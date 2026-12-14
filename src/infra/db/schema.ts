import {sql} from 'drizzle-orm'
import {check, index, integer, sqliteTable, text, uniqueIndex} from 'drizzle-orm/sqlite-core'

export const usersTable = sqliteTable(
  'users',
  {
    id: integer('id', {mode: 'number'}).primaryKey(), // Telegram ID
    username: text('username'),
    firstName: text('first_name'),
    languageCode: text('language_code').notNull().default('en'),
    nwcTips: integer('nwc_tips', {mode: 'boolean'}).notNull().default(false),
    nwcUrl: text('nwc_url'),
    /** Voluntary % tip to platform owner on eligible payments. 0 = off. Existing users migrate at 0. */
    donationPercent: integer('donation_percent', {mode: 'number'}).notNull().default(0),
    /** tips = only group/private tips; all = tips + pay LN invoice. */
    donationScope: text('donation_scope', {enum: ['tips', 'all']})
      .notNull()
      .default('all'),
    /**
     * When the one-time offer to turn on auto-% was shown after a tip. Null = never shown.
     * Set before the offer is sent and cleared again only if it could not be delivered.
     */
    donationOfferShownAt: integer('donation_offer_shown_at', {mode: 'timestamp'}),
    /** In-bot monthly auto-donate amount; 0 = disabled. */
    monthlyDonationSats: integer('monthly_donation_sats', {mode: 'number'}).notNull().default(0),
    /** Next due time for monthly donation; null when off. */
    monthlyDonationNextAt: integer('monthly_donation_next_at', {mode: 'timestamp'}),
    /** In-flight monthly donation hash; reconcile before retrying and clear after settlement. */
    monthlyDonationLastHash: text('monthly_donation_last_hash'),
    monthlyDonationExpiresAt: integer('monthly_donation_expires_at', {mode: 'timestamp'}),
    /** Last time we sent a monthly-fail PM (throttle). */
    monthlyDonationLastFailNotifyAt: integer('monthly_donation_last_fail_notify_at', {
      mode: 'timestamp',
    }),
    /** User blocked the bot in private chat (or unreachable); skip broadcasts. */
    botBlocked: integer('bot_blocked', {mode: 'boolean'}).notNull().default(false),
    /** Latest living-menu message in the private chat (`chat_id` = user id). */
    lastMenuMessageId: integer('last_menu_message_id', {mode: 'number'}),
    /** Latest decorated private notification message. */
    lastNotificationMessageId: integer('last_notification_message_id', {mode: 'number'}),
    /** JSON `inline_keyboard` of that notification without the open-menu row. */
    lastNotificationBaseMarkup: text('last_notification_base_markup'),
    /** True for one-off validation/error notices: superseding them deletes instead of stripping. */
    lastNotificationTransient: integer('last_notification_transient', {mode: 'boolean'})
      .notNull()
      .default(false),
    /** Latest join-request payment screen: a second, temporary menu the next menu clears. */
    lastJoinMessageId: integer('last_join_message_id', {mode: 'number'}),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    index('username_idx').on(table.username),
    index('users_monthly_donation_due_idx')
      .on(table.monthlyDonationNextAt)
      .where(sql`${table.monthlyDonationSats} > 0 AND ${table.monthlyDonationNextAt} is not null`),
    index('users_bot_blocked_idx').on(table.botBlocked),
  ],
)

/** Successful platform donations only (percent / one-shot / monthly) for stats + audit. */
export const donationsTable = sqliteTable(
  'donations',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    amountSats: integer('amount_sats', {mode: 'number'}).notNull(),
    kind: text('kind', {enum: ['percent', 'one_shot', 'monthly']}).notNull(),
    paymentHash: text('payment_hash'),
    /** Retain feature funding ownership after pending reconciliation removes its row. */
    attemptId: text('attempt_id'),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    index('donations_user_id_idx').on(table.userId),
    /** Rolling window aggregates (e.g. last 30 days on /donate). */
    index('donations_created_at_idx').on(table.createdAt),
  ],
)

/** Unresolved fee invoices, kept separately for every independent collection. */
export const pendingDonationPaymentsTable = sqliteTable(
  'pending_donation_payments',
  {
    paymentHash: text('payment_hash').primaryKey(),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    kind: text('kind', {enum: ['one_shot', 'percent', 'feature_request']}).notNull(),
    attemptId: text('attempt_id'),
    amountSats: integer('amount_sats', {mode: 'number'}).notNull(),
    expiresAt: integer('expires_at', {mode: 'timestamp'}).notNull(),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    index('pending_donation_payments_user_kind_idx').on(table.userId, table.kind),
    check(
      'pending_donation_payments_kind_check',
      sql`${table.kind} in ('one_shot', 'percent', 'feature_request')`,
    ),
  ],
)

/** Cross-process issuance lease; percent collections never acquire this slot. */
export const donationPaymentSlotsTable = sqliteTable('donation_payment_slots', {
  key: text('key').primaryKey(),
  token: text('token').notNull(),
  expiresAt: integer('expires_at', {mode: 'timestamp'}).notNull(),
})

/**
 * Singleton running total of successful platform donations (all-time).
 * Updated atomically with each ledger insert so /donate does not SUM the full history.
 * Row id is always 1.
 */
export const donationPlatformStatsTable = sqliteTable(
  'donation_platform_stats',
  {
    id: integer('id', {mode: 'number'}).primaryKey(),
    totalSats: integer('total_sats', {mode: 'number'}).notNull().default(0),
    totalCount: integer('total_count', {mode: 'number'}).notNull().default(0),
    updatedAt: integer('updated_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [check('donation_platform_stats_singleton', sql`${table.id} = 1`)],
)

export const conversationsTable = sqliteTable('conversations', {
  key: text('key').primaryKey(),
  version: text('version', {mode: 'json'}).notNull(),
  state: text('state', {mode: 'json'}).notNull(),
})

export const pendingInvoicesTable = sqliteTable('pending_invoices', {
  paymentRequest: text('payment_request').primaryKey(),
  paymentHash: text('payment_hash').notNull(), // lnbits payment hash
  userId: integer('user_id', {mode: 'number'})
    .notNull()
    .references(() => usersTable.id, {onDelete: 'cascade'}),
  expiresAt: integer('expires_at', {mode: 'timestamp'})
    .notNull()
    .default(sql`(unixepoch() + 60 * 60 * 24 * 7)`), // 7 days
  createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  /** Private chat that holds the live invoice widget. Null when the QR photo fallback was used. */
  widgetChatId: integer('widget_chat_id', {mode: 'number'}),
  widgetMessageId: integer('widget_message_id', {mode: 'number'}),
})

// only for paid chats
export const chatsTable = sqliteTable('chats', {
  id: integer('id', {mode: 'number'}).primaryKey(), // Telegram ID
  title: text('title').notNull(),
  type: text('type', {enum: ['channel', 'supergroup']}).notNull(),
  price: integer('price', {mode: 'number'}).notNull().default(1000), // Price for subscription in satoshis
  status: text('status', {enum: ['active', 'inactive', 'no_access']}) // no_access - bot was removed from the chat or rights were changed
    .notNull()
    .default('inactive'),
  paymentType: text('payment_type', {enum: ['one_time', 'monthly']})
    .notNull()
    .default('one_time'),
  ownerId: integer('owner_id', {mode: 'number'})
    .notNull()
    .references(() => usersTable.id, {onDelete: 'cascade'}),
  customMessageEn: text('custom_message_en'),
  customMessageRu: text('custom_message_ru'),
  /** When true and watchonlyWalletId is set, members may pay on-chain. */
  onchainEnabled: integer('onchain_enabled', {mode: 'boolean'}).notNull().default(false),
  /** Admin zpub/xpub as pasted (display / recreate). */
  onchainMasterpub: text('onchain_masterpub'),
  /** LNbits Watch-Only wallet id that receives on-chain payments for this chat. */
  watchonlyWalletId: text('watchonly_wallet_id'),
  /** Fingerprint returned by Watch-Only on wallet create. */
  onchainFingerprint: text('onchain_fingerprint'),
  createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
})

export const subscriptionsTable = sqliteTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    chatId: integer('chat_id', {mode: 'number'})
      .notNull()
      .references(() => chatsTable.id, {onDelete: 'cascade'}),
    price: integer('price', {mode: 'number'}).notNull(), // satoshis
    endsAt: integer('ends_at', {mode: 'timestamp'}), // if null - permanent access
    autoRenew: integer('auto_renew', {mode: 'boolean'}).notNull().default(true),
    notificationSent: integer('notification_sent', {mode: 'boolean'}).notNull().default(false), // if true, notification about expiration was sent
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [uniqueIndex('subscriptions_user_chat_unique').on(table.userId, table.chatId)],
)

export const subscriptionIntentsTable = sqliteTable(
  'subscription_intents',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    chatId: integer('chat_id', {mode: 'number'})
      .notNull()
      .references(() => chatsTable.id, {onDelete: 'cascade'}),
    kind: text('kind', {enum: ['join', 'renewal']}).notNull(),
    status: text('status', {enum: ['legacy', 'open', 'won', 'completed']})
      .notNull()
      .default('open'),
    winnerAttemptId: text('winner_attempt_id'),
    attemptReservationId: text('attempt_reservation_id'),
    attemptReservationExpiresAt: integer('attempt_reservation_expires_at', {mode: 'timestamp'}),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check(
      'subscription_intents_status_check',
      sql`${table.status} in ('legacy', 'open', 'won', 'completed')`,
    ),
    check(
      'subscription_intents_winner_check',
      sql`(${table.status} in ('legacy', 'open') and ${table.winnerAttemptId} is null)
          or (${table.status} in ('won', 'completed') and ${table.winnerAttemptId} is not null)`,
    ),
    check(
      'subscription_intents_reservation_check',
      sql`(${table.attemptReservationId} is null and ${table.attemptReservationExpiresAt} is null)
          or (${table.status} = 'open' and ${table.attemptReservationId} is not null
              and ${table.attemptReservationExpiresAt} is not null)`,
    ),
    uniqueIndex('subscription_intents_active_user_chat_kind_unique')
      .on(table.userId, table.chatId, table.kind)
      .where(sql`${table.status} in ('open', 'won')`),
  ],
)

export const subscriptionPaymentsTable = sqliteTable(
  'subscription_payments',
  {
    id: text('id').primaryKey(),
    intentId: text('intent_id')
      .notNull()
      .references(() => subscriptionIntentsTable.id, {onDelete: 'cascade'}),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    chatId: integer('chat_id', {mode: 'number'})
      .notNull()
      .references(() => chatsTable.id, {onDelete: 'cascade'}),
    paymentRequest: text('payment_request').notNull(),
    paymentHash: text('payment_hash').notNull(), // lnbits payment hash
    price: integer('price', {mode: 'number'}).notNull(), // satoshis
    subscriptionType: text('subscription_type', {enum: ['one_time', 'monthly']}).notNull(),
    /**
     * Whether this payment buys initial access or extends an existing subscription. Only used to pick
     * the right message once it settles — telling a renewing subscriber they "received access" reads
     * as if something was wrong.
     */
    kind: text('kind', {enum: ['join', 'renewal']})
      .notNull()
      .default('join'),
    expiresAt: integer('expires_at', {mode: 'timestamp'}),
    isCurrent: integer('is_current', {mode: 'boolean'}).notNull().default(true),
    attemptStatus: text('attempt_status', {enum: ['pending', 'processed', 'expired']})
      .notNull()
      .default('pending'),
    processedAt: integer('processed_at', {mode: 'timestamp'}),
    /** Set when chat access has been granted; prevents double-extend on settle retry. */
    settledAt: integer('settled_at', {mode: 'timestamp'}),
    /**
     * Settle attempts made after the invoice was confirmed paid. Once it reaches
     * MAX_SETTLE_ATTEMPTS the cron stops picking the payment up, but the row is kept for review.
     */
    settleAttempts: integer('settle_attempts', {mode: 'number'}).notNull().default(0),
    /**
     * payment_hash of the owner payout invoice, written *before* it is paid. On a retry it lets us
     * ask LNbits whether that payout already went through instead of issuing a second one.
     */
    payoutHash: text('payout_hash'),
    /** Same idea as payoutHash, for the master → fee-collection wallet transfer. */
    feePayoutHash: text('fee_payout_hash'),
    /** Must be persisted before refunding a duplicate paid attempt. */
    refundPayoutHash: text('refund_payout_hash'),
    refundedAt: integer('refunded_at', {mode: 'timestamp'}),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check(
      'subscription_payments_status_check',
      sql`${table.attemptStatus} in ('pending', 'processed', 'expired')`,
    ),
    check(
      'subscription_payments_processed_check',
      sql`${table.attemptStatus} = 'pending' or ${table.processedAt} is not null`,
    ),
    check(
      'subscription_payments_refund_check',
      sql`${table.refundedAt} is null
          or (${table.refundPayoutHash} is not null and ${table.processedAt} is not null)`,
    ),
    uniqueIndex('subscription_payments_payment_request_unique').on(table.paymentRequest),
    uniqueIndex('subscription_payments_payment_hash_unique').on(table.paymentHash),
    uniqueIndex('subscription_payments_current_intent_unique')
      .on(table.intentId)
      .where(sql`${table.isCurrent} = 1`),
  ],
)

/**
 * On-chain join attempts via SatsPay + Watch-Only.
 * Grant wiring may link `subscriptionPaymentId` once access is completed.
 */
export const onchainChatPaymentsTable = sqliteTable(
  'onchain_chat_payments',
  {
    id: text('id').primaryKey(),
    chatId: integer('chat_id', {mode: 'number'})
      .notNull()
      .references(() => chatsTable.id, {onDelete: 'cascade'}),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    satspayChargeId: text('satspay_charge_id').notNull(),
    address: text('address').notNull(),
    amountSats: integer('amount_sats', {mode: 'number'}).notNull(),
    status: text('status', {
      enum: ['pending', 'grace', 'paid', 'expired', 'cancelled'],
    })
      .notNull()
      .default('pending'),
    /** UI TTL (edit message “expired”). */
    expiresAt: integer('expires_at', {mode: 'timestamp'}).notNull(),
    /** Keep polling / accepting late payment until this time. */
    watchUntil: integer('watch_until', {mode: 'timestamp'}).notNull(),
    paidAt: integer('paid_at', {mode: 'timestamp'}),
    txid: text('txid'),
    telegramChatId: integer('telegram_chat_id', {mode: 'number'}),
    telegramMessageId: integer('telegram_message_id', {mode: 'number'}),
    /** Linked LN-shaped subscription_payments row used for grant/intent. */
    subscriptionPaymentId: text('subscription_payment_id').references(
      () => subscriptionPaymentsTable.id,
      {onDelete: 'set null'},
    ),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check(
      'onchain_chat_payments_status_check',
      sql`${table.status} in ('pending', 'grace', 'paid', 'expired', 'cancelled')`,
    ),
    uniqueIndex('onchain_chat_payments_satspay_charge_id_unique').on(table.satspayChargeId),
    index('onchain_chat_payments_open_idx').on(table.status, table.watchUntil),
    index('onchain_chat_payments_user_chat_idx').on(table.userId, table.chatId),
  ],
)

/** Admin broadcast campaign header (recipients purged after completion). */
export const broadcastsTable = sqliteTable(
  'broadcasts',
  {
    id: text('id').primaryKey(),
    adminUserId: integer('admin_user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    locale: text('locale', {enum: ['en', 'ru']}).notNull(),
    sourceChatId: integer('source_chat_id', {mode: 'number'}).notNull(),
    sourceMessageId: integer('source_message_id', {mode: 'number'}).notNull(),
    /** JSON snapshot of the source message inline keyboard (`copyMessage` replaces markup). */
    sourceReplyMarkup: text('source_reply_markup'),
    status: text('status', {
      enum: ['sending', 'completed', 'cancelled', 'failed'],
    })
      .notNull()
      .default('sending'),
    totalCount: integer('total_count', {mode: 'number'}).notNull().default(0),
    sentCount: integer('sent_count', {mode: 'number'}).notNull().default(0),
    failedCount: integer('failed_count', {mode: 'number'}).notNull().default(0),
    skippedCount: integer('skipped_count', {mode: 'number'}).notNull().default(0),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
    startedAt: integer('started_at', {mode: 'timestamp'}),
    completedAt: integer('completed_at', {mode: 'timestamp'}),
    reportSentAt: integer('report_sent_at', {mode: 'timestamp'}),
  },
  table => [
    check(
      'broadcasts_status_check',
      sql`${table.status} in ('sending', 'completed', 'cancelled', 'failed')`,
    ),
    check('broadcasts_locale_check', sql`${table.locale} in ('en', 'ru')`),
    index('broadcasts_status_idx').on(table.status),
    index('broadcasts_completed_at_idx').on(table.completedAt),
  ],
)

/** Per-user delivery state for an in-flight broadcast (deleted when campaign finishes). */
export const broadcastRecipientsTable = sqliteTable(
  'broadcast_recipients',
  {
    broadcastId: text('broadcast_id')
      .notNull()
      .references(() => broadcastsTable.id, {onDelete: 'cascade'}),
    userId: integer('user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    status: text('status', {
      enum: ['pending', 'sent', 'failed', 'skipped'],
    })
      .notNull()
      .default('pending'),
    error: text('error'),
    updatedAt: integer('updated_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check(
      'broadcast_recipients_status_check',
      sql`${table.status} in ('pending', 'sent', 'failed', 'skipped')`,
    ),
    uniqueIndex('broadcast_recipients_pk').on(table.broadcastId, table.userId),
    index('broadcast_recipients_pending_idx')
      .on(table.broadcastId, table.status)
      .where(sql`${table.status} = 'pending'`),
  ],
)

/**
 * One private-send confirmation. The id is the attempt nonce, not sender/recipient/amount,
 * so a later genuine send of the same amount is a new row.
 * `invoice_hash` is written before that invoice is paid. Status is only pending or settled.
 */
export const dmTransfersTable = sqliteTable(
  'dm_transfers',
  {
    id: text('id').primaryKey(),
    fromUserId: integer('from_user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    toUserId: integer('to_user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    sats: integer('sats', {mode: 'number'}).notNull(),
    status: text('status', {enum: ['pending', 'settled']}).notNull(),
    /**
     * Where this attempt is. `invoice_saved` has not called pay. `pay_unknown` has.
     * `provider_accepted` means the wallet accepted the debit even if a later lookup failed.
     * `needs_review` is ambiguous and is not paid again. `abandoned` never left.
     */
    phase: text('phase', {
      enum: [
        'reserved',
        'invoice_saved',
        'pay_unknown',
        'provider_accepted',
        'needs_review',
        'settled',
        'abandoned',
      ],
    })
      .notNull()
      .default('reserved'),
    rail: text('rail', {enum: ['internal', 'nwc']})
      .notNull()
      .default('internal'),
    /** Recipient invoice, persisted before pay. */
    invoiceHash: text('invoice_hash'),
    bolt11: text('bolt11'),
    providerAccepted: integer('provider_accepted', {mode: 'boolean'}).notNull().default(false),
    providerPaymentHash: text('provider_payment_hash'),
    /** Fee-collection invoice, persisted before that pay. Null until a fee is attempted. */
    feeHash: text('fee_hash'),
    feeBolt11: text('fee_bolt11'),
    feeAmountSats: integer('fee_amount_sats', {mode: 'number'}),
    /** Legacy invoices may already be in flight. Only a new save or a paused pay clears this. */
    feePayAttempted: integer('fee_pay_attempted', {mode: 'boolean'}).notNull().default(true),
    feePayAttempts: integer('fee_pay_attempts', {mode: 'number'}).notNull().default(1),
    /** Fence concurrent pay calls, including a retryable lookup while a POST is starting. */
    feePayClaimExpiresAt: integer('fee_pay_claim_expires_at', {mode: 'timestamp'}),
    /** Optional fee was declined or exhausted its safe retries. Not a failure of the send. */
    feeSkipped: integer('fee_skipped', {mode: 'boolean'}).notNull().default(false),
    /** True while one worker is sending the recipient notice. Not the same as delivered. */
    noticeClaimed: integer('notice_claimed', {mode: 'boolean'}).notNull().default(false),
    /** Lease end. A crash mid-send can be retried after this time. */
    noticeClaimExpiresAt: integer('notice_claim_expires_at', {mode: 'timestamp'}),
    noticeSent: integer('notice_sent', {mode: 'boolean'}).notNull().default(false),
    /** Telegram 403 or the attempt cap. Recovery must not retry this notice. */
    noticeDropped: integer('notice_dropped', {mode: 'boolean'}).notNull().default(false),
    noticeAttempts: integer('notice_attempts', {mode: 'number'}).notNull().default(0),
    /** The sender already saw the outcome, in the wizard or in a later message. */
    senderNotified: integer('sender_notified', {mode: 'boolean'}).notNull().default(false),
    reviewLogged: integer('review_logged', {mode: 'boolean'}).notNull().default(false),
    reviewNotified: integer('review_notified', {mode: 'boolean'}).notNull().default(false),
    reviewAfter: integer('review_after', {mode: 'timestamp'}),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check('dm_transfers_status_check', sql`${table.status} in ('pending', 'settled')`),
    uniqueIndex('dm_transfers_one_open')
      .on(table.fromUserId, table.toUserId)
      .where(
        sql`${table.status} = 'pending' AND ${table.phase} in ('pay_unknown', 'provider_accepted', 'needs_review')`,
      ),
  ],
)

/**
 * One LNURL or Lightning-address pay. The id is this attempt, not the recipient,
 * so a later send is a new row. `invoice_hash` is written before that bolt11 is paid.
 * A new attempt cannot enter `pay_unknown` while another for the same recipient is unresolved.
 */
export const lnurlPayAttemptsTable = sqliteTable(
  'lnurl_pay_attempts',
  {
    id: text('id').primaryKey(),
    fromUserId: integer('from_user_id', {mode: 'number'})
      .notNull()
      .references(() => usersTable.id, {onDelete: 'cascade'}),
    /** Normalized lightning address or LNURL. Not a ZapGram user id. */
    recipient: text('recipient').notNull(),
    sats: integer('sats', {mode: 'number'}).notNull(),
    status: text('status', {enum: ['pending', 'settled']}).notNull(),
    phase: text('phase', {
      enum: [
        'reserved',
        'invoice_saved',
        'pay_unknown',
        'provider_accepted',
        'needs_review',
        'settled',
        'abandoned',
      ],
    })
      .notNull()
      .default('reserved'),
    rail: text('rail', {enum: ['internal', 'nwc']})
      .notNull()
      .default('internal'),
    invoiceHash: text('invoice_hash'),
    bolt11: text('bolt11'),
    providerAccepted: integer('provider_accepted', {mode: 'boolean'}).notNull().default(false),
    providerPaymentHash: text('provider_payment_hash'),
    reviewLogged: integer('review_logged', {mode: 'boolean'}).notNull().default(false),
    reviewNotified: integer('review_notified', {mode: 'boolean'}).notNull().default(false),
    reviewAfter: integer('review_after', {mode: 'timestamp'}),
    senderNotified: integer('sender_notified', {mode: 'boolean'}).notNull().default(false),
    createdAt: integer('created_at', {mode: 'timestamp'}).notNull().default(sql`(unixepoch())`),
  },
  table => [
    check('lnurl_pay_attempts_status_check', sql`${table.status} in ('pending', 'settled')`),
    uniqueIndex('lnurl_pay_attempts_one_open')
      .on(table.fromUserId, table.recipient)
      .where(
        sql`${table.status} = 'pending' AND ${table.phase} in ('pay_unknown', 'provider_accepted', 'needs_review')`,
      ),
    // One settled debit per invoice. A second attempt cannot collect another donation for it.
    uniqueIndex('lnurl_pay_attempts_one_settled_hash')
      .on(table.invoiceHash)
      .where(sql`${table.invoiceHash} is not null AND ${table.status} = 'settled'`),
  ],
)

/** Claimed before paying a group tip; retained even when payment fails. */
export const tipCommandsTable = sqliteTable(
  'tip_commands',
  {
    chatId: integer('chat_id').notNull(),
    fromUserId: integer('from_user_id').notNull(),
    messageId: integer('message_id').notNull(),
    date: integer('date').notNull(),
  },
  table => [
    uniqueIndex('tip_commands_command_unique').on(
      table.chatId,
      table.fromUserId,
      table.messageId,
      table.date,
    ),
  ],
)
