import type {AppLogger} from '@infra/logger.js'
import {ephemeralReceiverUserId} from '@telegram/helpers/identifiable-sender.js'
import type {Context} from 'grammy'

type ContextWithLog = Context & {log: AppLogger}

/**
 * Tells the sender, and only the sender, that a slow command is still running.
 *
 * The notice is a Telegram ephemeral message sent after `delayMs`; a command that finishes sooner
 * never shows it. Once the command ends the notice is deleted, so a stale "sending…" does not
 * outlive the confirmation. Best-effort: a sender with no deliverable user id (anonymous admin,
 * send-as channel) or a refused ephemeral send gets no hint, and nothing here throws.
 *
 * @returns stop function: cancels a hint that is not out yet, or removes the one that is.
 */
export function startEphemeralHint(ctx: ContextWithLog, text: string, delayMs: number): () => void {
  const receiverUserId = ephemeralReceiverUserId(ctx)
  if (receiverUserId === undefined) return () => undefined

  let stopped = false
  let shown: {chatId: number; ephemeralId: number} | undefined

  const remove = (hint: {chatId: number; ephemeralId: number}) =>
    ctx.api
      .deleteEphemeralMessage(hint.chatId, receiverUserId, hint.ephemeralId)
      .catch((error: unknown) => ctx.log.debug({error}, 'Could not remove the progress hint'))

  const timeout = setTimeout(() => {
    ctx
      .reply(text, {receiver_user_id: receiverUserId})
      .then(sent => {
        if (sent.ephemeral_message_id === undefined) return
        shown = {chatId: sent.chat.id, ephemeralId: sent.ephemeral_message_id}
        // The command finished while the hint was still being sent.
        if (stopped) void remove(shown)
      })
      .catch((error: unknown) => ctx.log.debug({error}, 'Could not send the progress hint'))
  }, delayMs)

  return () => {
    stopped = true
    clearTimeout(timeout)
    if (!shown) return
    const hint = shown
    shown = undefined
    void remove(hint)
  }
}
