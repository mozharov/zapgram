import {getRuntime} from '../runtime.js'

/** Keep source outage/recovery detection alive even when nobody is sending. */
export async function checkBackendFundingSource(): Promise<void> {
  await getRuntime().outgoingLiquidity?.check({refresh: true})
}
