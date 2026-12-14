/**
 * Typed callback_data routes: one definition builds keyboard strings and parses
 * grammY callbackQuery matches, so they cannot drift apart.
 */

export type CallbackRoute<T extends Record<string, unknown>> = {
  readonly name: string
  readonly pattern: RegExp
  parse: (match: string | RegExpMatchArray) => T
  build: (params: T) => string
}

export function defineCallback<T extends Record<string, unknown>>(
  name: string,
  pattern: RegExp,
  parse: (match: RegExpMatchArray) => T,
  build: (params: T) => string,
): CallbackRoute<T> {
  return {
    name,
    pattern,
    parse(match) {
      if (typeof match === 'string') {
        const m = pattern.exec(match)
        if (!m) throw new Error(`Invalid callback data for ${name}: ${match}`)
        return parse(m)
      }
      return parse(match)
    },
    build,
  }
}

function requireGroup(match: RegExpMatchArray, index: number, name: string): string {
  const value = match[index]
  if (value === undefined) throw new Error(`Invalid callback match for ${name}`)
  return value
}

// --- Chat list / detail ---

export const chatsPageRoute = defineCallback(
  'chats-page',
  /^chats:(\d+)$/,
  match => {
    const page = parseInt(requireGroup(match, 1, 'chats-page'), 10)
    if (Number.isNaN(page) || page <= 0) return {page: 1}
    return {page}
  },
  ({page}) => `chats:${page}`,
)

export const chatRoute = defineCallback(
  'chat',
  /^chat:(-?\d+)$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat'), 10)}),
  ({chatId}) => `chat:${chatId}`,
)

export const chatPaidAccessRoute = defineCallback(
  'chat-paid-access',
  /^chat:(-?\d+):(on|off)-paid$/,
  match => {
    const chatId = parseInt(requireGroup(match, 1, 'chat-paid-access'), 10)
    const action = requireGroup(match, 2, 'chat-paid-access')
    if (action !== 'on' && action !== 'off') throw new Error('Invalid paid-access action')
    return {chatId, status: (action === 'on' ? 'active' : 'inactive') as 'active' | 'inactive'}
  },
  ({chatId, status}) => `chat:${chatId}:${status === 'active' ? 'on' : 'off'}-paid`,
)

export const chatPaymentTypeRoute = defineCallback(
  'chat-payment-type',
  /^chat:(-?\d+):turn-(one_time|monthly)$/,
  match => {
    const chatId = parseInt(requireGroup(match, 1, 'chat-payment-type'), 10)
    const paymentType = requireGroup(match, 2, 'chat-payment-type')
    if (paymentType !== 'one_time' && paymentType !== 'monthly') {
      throw new Error('Invalid payment type')
    }
    return {chatId, paymentType: paymentType as 'one_time' | 'monthly'}
  },
  ({chatId, paymentType}) => `chat:${chatId}:turn-${paymentType}`,
)

export const chatChangePriceRoute = defineCallback(
  'chat-change-price',
  /^chat:(-?\d+):change-price$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-change-price'), 10)}),
  ({chatId}) => `chat:${chatId}:change-price`,
)

export const chatCustomMessageRoute = defineCallback(
  'chat-custom-message',
  /^chat:(-?\d+):custom-message$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-custom-message'), 10)}),
  ({chatId}) => `chat:${chatId}:custom-message`,
)

export const chatEditCustomMessageRoute = defineCallback(
  'chat-edit-custom-message',
  /^chat:(-?\d+):edit-custom-message$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-edit-custom-message'), 10)}),
  ({chatId}) => `chat:${chatId}:edit-custom-message`,
)

export const chatRemoveCustomMessageRoute = defineCallback(
  'chat-remove-custom-message',
  /^chat:(-?\d+):remove-custom-message$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-remove-custom-message'), 10)}),
  ({chatId}) => `chat:${chatId}:remove-custom-message`,
)

export const chatCustomMessageEditRoute = defineCallback(
  'chat-custom-message-edit',
  /^chat:(-?\d+):custom-message:edit:(ru|en)$/,
  match => ({
    chatId: parseInt(requireGroup(match, 1, 'chat-custom-message-edit'), 10),
    locale: requireGroup(match, 2, 'chat-custom-message-edit') as 'ru' | 'en',
  }),
  ({chatId, locale}) => `chat:${chatId}:custom-message:edit:${locale}`,
)

export const chatCustomMessagePreviewRoute = defineCallback(
  'chat-custom-message-preview',
  /^chat:(-?\d+):custom-message:preview:(ru|en)$/,
  match => ({
    chatId: parseInt(requireGroup(match, 1, 'chat-custom-message-preview'), 10),
    locale: requireGroup(match, 2, 'chat-custom-message-preview') as 'ru' | 'en',
  }),
  ({chatId, locale}) => `chat:${chatId}:custom-message:preview:${locale}`,
)

export const chatCustomMessageResetRoute = defineCallback(
  'chat-custom-message-reset',
  /^chat:(-?\d+):custom-message:reset:(ru|en)$/,
  match => ({
    chatId: parseInt(requireGroup(match, 1, 'chat-custom-message-reset'), 10),
    locale: requireGroup(match, 2, 'chat-custom-message-reset') as 'ru' | 'en',
  }),
  ({chatId, locale}) => `chat:${chatId}:custom-message:reset:${locale}`,
)

export const chatOnchainEnableRoute = defineCallback(
  'chat-onchain-enable',
  /^chat:(-?\d+):onchain-enable$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-onchain-enable'), 10)}),
  ({chatId}) => `chat:${chatId}:onchain-enable`,
)

export const chatOnchainDisableRoute = defineCallback(
  'chat-onchain-disable',
  /^chat:(-?\d+):onchain-disable$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'chat-onchain-disable'), 10)}),
  ({chatId}) => `chat:${chatId}:onchain-disable`,
)

// --- Subscriptions ---

export const subscriptionsPageRoute = defineCallback(
  'subscriptions-page',
  /^subscriptions:(\d+)$/,
  match => {
    const page = parseInt(requireGroup(match, 1, 'subscriptions-page'), 10)
    if (Number.isNaN(page) || page <= 0) return {page: 1}
    return {page}
  },
  ({page}) => `subscriptions:${page}`,
)

export const subscriptionRoute = defineCallback(
  'subscription',
  /^subscription:([a-f0-9-]+)$/,
  match => ({subscriptionId: requireGroup(match, 1, 'subscription')}),
  ({subscriptionId}) => `subscription:${subscriptionId}`,
)

export const subscriptionRenewRoute = defineCallback(
  'subscription-renew',
  /^subscription:([a-f0-9-]+):renew$/,
  match => ({subscriptionId: requireGroup(match, 1, 'subscription-renew')}),
  ({subscriptionId}) => `subscription:${subscriptionId}:renew`,
)

export const paySubscriptionRoute = defineCallback(
  'pay-subscription',
  /^pay-sub:([a-f0-9-]+):(wallet|nwc)$/,
  match => {
    const paymentId = requireGroup(match, 1, 'pay-subscription')
    const from = requireGroup(match, 2, 'pay-subscription')
    if (from !== 'wallet' && from !== 'nwc') throw new Error('Invalid pay-subscription source')
    return {paymentId, from: from as 'wallet' | 'nwc'}
  },
  ({paymentId, from}) => `pay-sub:${paymentId}:${from}`,
)

/** Member chooses on-chain rail for a paid chat join. */
export const payOnchainRoute = defineCallback(
  'pay-onchain',
  /^pay-onchain:(-?\d+)$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'pay-onchain'), 10)}),
  ({chatId}) => `pay-onchain:${chatId}`,
)

/** Member switches join invoice view back to Lightning from on-chain / chooser. */
export const payLightningRoute = defineCallback(
  'pay-lightning',
  /^pay-lightning:(-?\d+)$/,
  match => ({chatId: parseInt(requireGroup(match, 1, 'pay-lightning'), 10)}),
  ({chatId}) => `pay-lightning:${chatId}`,
)

/**
 * Pay for join from a specific balance rail without showing an invoice first.
 * Invoice is minted and paid inside the handler (chooser has no payment id yet).
 */
export const payJoinBalanceRoute = defineCallback(
  'pay-join-balance',
  /^pay-join-balance:(-?\d+):(wallet|nwc)$/,
  match => {
    const chatId = parseInt(requireGroup(match, 1, 'pay-join-balance'), 10)
    const from = requireGroup(match, 2, 'pay-join-balance')
    if (from !== 'wallet' && from !== 'nwc') throw new Error('Invalid pay-join-balance source')
    return {chatId, from: from as 'wallet' | 'nwc'}
  },
  ({chatId, from}) => `pay-join-balance:${chatId}:${from}`,
)

// --- Donations ---

export const donationPercentRoute = defineCallback(
  'donation-percent',
  /^donation:percent:(\d+)$/,
  match => ({percent: parseInt(requireGroup(match, 1, 'donation-percent'), 10)}),
  ({percent}) => `donation:percent:${percent}`,
)

/** Buttons of the one-time offer after a tip: a percent to turn on, or `skip` for «Not now». */
export const donationOfferRoute = defineCallback(
  'donation-offer',
  /^donation-offer:(\d+|skip)$/,
  match => {
    const choice = requireGroup(match, 1, 'donation-offer')
    return {percent: choice === 'skip' ? ('skip' as const) : parseInt(choice, 10)}
  },
  ({percent}) => `donation-offer:${percent}`,
)

export const donationScopeRoute = defineCallback(
  'donation-scope',
  /^donation:scope:(tips|all)$/,
  match => {
    const scope = requireGroup(match, 1, 'donation-scope')
    if (scope !== 'tips' && scope !== 'all') throw new Error('Invalid donation scope')
    return {scope: scope as 'tips' | 'all'}
  },
  ({scope}) => `donation:scope:${scope}`,
)

export const donateAmountRoute = defineCallback(
  'donate-amount',
  /^donate:amount:(\d+)$/,
  match => ({amountSats: parseInt(requireGroup(match, 1, 'donate-amount'), 10)}),
  ({amountSats}) => `donate:amount:${amountSats}`,
)

export const donateMonthlyAmountRoute = defineCallback(
  'donate-monthly-amount',
  /^donate:monthly:(\d+)$/,
  match => ({amountSats: parseInt(requireGroup(match, 1, 'donate-monthly-amount'), 10)}),
  ({amountSats}) => `donate:monthly:${amountSats}`,
)

export const featureFundAmountRoute = defineCallback(
  'feature-fund-amount',
  /^feature:fund:(\d+)$/,
  match => ({amountSats: parseInt(requireGroup(match, 1, 'feature-fund-amount'), 10)}),
  ({amountSats}) => `feature:fund:${amountSats}`,
)

export const broadcastLocaleRoute = defineCallback(
  'broadcast-locale',
  /^broadcast:locale:(en|ru)$/,
  match => ({locale: requireGroup(match, 1, 'broadcast-locale') as 'en' | 'ru'}),
  ({locale}) => `broadcast:locale:${locale}`,
)

export const broadcastConfirmRoute = defineCallback(
  'broadcast-confirm',
  /^broadcast:confirm:(yes|no)$/,
  match => ({action: requireGroup(match, 1, 'broadcast-confirm') as 'yes' | 'no'}),
  ({action}) => `broadcast:confirm:${action}`,
)

/** Pay the bolt11 in the offer's reply. The invoice does not fit in callback_data. */
export const payPastedRoute = defineCallback(
  'pay-pasted',
  /^pay-pasted:([0-9a-f]{16})$/,
  match => ({token: requireGroup(match, 1, 'pay-pasted')}),
  ({token}) => `pay-pasted:${token}`,
)

export const payPastedBackRoute = defineCallback(
  'pay-pasted-back',
  /^pay-pasted-back:([0-9a-f]{16})$/,
  match => ({token: requireGroup(match, 1, 'pay-pasted-back')}),
  ({token}) => `pay-pasted-back:${token}`,
)

/**
 * Label for analytics and logs. The Pay offer token is a hash of the user and the
 * invoice, so those two routes keep only the route name. The button still sends
 * the full callback_data; payment matching does not use this.
 */
const callbackRoutesWithoutPayload = [payPastedRoute, payPastedBackRoute] as const

export function callbackDataForAnalytics(data: string): string {
  for (const route of callbackRoutesWithoutPayload) {
    if (route.pattern.test(data)) return route.name
  }
  return data
}

/** All parameterized routes — used by tests for round-trip coverage. */
export const parameterizedRoutes = [
  chatsPageRoute,
  chatRoute,
  chatPaidAccessRoute,
  chatPaymentTypeRoute,
  chatChangePriceRoute,
  chatCustomMessageRoute,
  chatEditCustomMessageRoute,
  chatRemoveCustomMessageRoute,
  chatCustomMessageEditRoute,
  chatCustomMessagePreviewRoute,
  chatCustomMessageResetRoute,
  chatOnchainEnableRoute,
  chatOnchainDisableRoute,
  subscriptionsPageRoute,
  subscriptionRoute,
  subscriptionRenewRoute,
  paySubscriptionRoute,
  payOnchainRoute,
  payLightningRoute,
  payJoinBalanceRoute,
  donationPercentRoute,
  donationOfferRoute,
  donationScopeRoute,
  donateAmountRoute,
  donateMonthlyAmountRoute,
  featureFundAmountRoute,
  broadcastLocaleRoute,
  broadcastConfirmRoute,
  payPastedRoute,
  payPastedBackRoute,
] as const

/** Static callback_data strings (no parse params). */
export const staticCallback = {
  wallet: 'wallet',
  openMenu: 'open-menu',
  settings: 'settings',
  help: 'help',
  cancel: 'cancel',
  sendMenu: 'send-menu',
  sendToUser: 'send-to-user',
  payInvoice: 'pay-invoice',
  createInvoice: 'create-invoice',
  addInvoiceMemo: 'add-invoice-memo',
  connectNwc: 'connect-nwc',
  disconnectNwc: 'disconnect-nwc',
  toggleNwcTips: 'toggle-nwc-tips',
  groupSettings: 'group-settings',
  donationSettings: 'donation-settings',
  donationCustomPercent: 'donation-custom-percent',
  donate: 'donate',
  donateCustom: 'donate-custom',
  donateMonthlyMenu: 'donate-monthly-menu',
  donateMonthlyDisable: 'donate-monthly-disable',
  donateMonthlyCustom: 'donate-monthly-custom',
  featureRequest: 'feature-request',
  featureFundSkip: 'feature-fund-skip',
} as const
