import type {AppLogger} from '@infra/logger.js'
import {scheduleEphemeralMessageDelete} from '@telegram/helpers/delete-message.js'
import {ephemeralReceiverUserId} from '@telegram/helpers/identifiable-sender.js'
import type {Context} from 'grammy'

type ContextWithLog = Context & {log: AppLogger}

/**
 * Tells the sender, and only the sender, that a slow command is still running.
 *
 * The notice is a Telegram ephemeral message sent after `delayMs`; a command that finishes sooner
 * never shows it. Once the command ends the notice is deleted (ephemeral deletes are retried once
 * after the temp-message delay, as everywhere else), so a stale "sending…" does not outlive the
 * confirmation. Should Telegram accept the send as an ordinary message, that one is deleted too. Best-effort: a sender with no deliverable user id (anonymous admin,
 * send-as channel) or a refused ephemeral send gets no hint, and nothing here throws.
 *
 * @returns stop function: cancels a hint that is not out yet, or removes the one that is.
 */
export function startEphemeralHint(
  ctx: ContextWithLog,
  text: string,
  {delayMs, retryDeleteMs}: {delayMs: number; retryDeleteMs: number},
): () => void {
  const receiverUserId = ephemeralReceiverUserId(ctx)
  if (receiverUserId === undefined) return () => undefined

  type Shown = {chatId: number; ephemeralId?: number; messageId?: number}
  let stopped = false
  let shown: Shown | undefined

  const remove = (hint: Shown) => {
    if (hint.ephemeralId !== undefined) {
      const {ephemeralId} = hint
      scheduleEphemeralMessageDelete(ctx, hint.chatId, receiverUserId, ephemeralId, retryDeleteMs)
      return ctx.api
        .deleteEphemeralMessage(hint.chatId, receiverUserId, ephemeralId)
        .catch((error: unknown) => ctx.log.debug({error}, 'Could not remove the progress hint'))
    }
    if (hint.messageId === undefined) return Promise.resolve()
    return ctx.api
      .deleteMessage(hint.chatId, hint.messageId)
      .catch((error: unknown) => ctx.log.debug({error}, 'Could not remove the progress hint'))
  }

  const timeout = setTimeout(() => {
    ctx
      .reply(text, {receiver_user_id: receiverUserId})
      .then(sent => {
        const hint: Shown = {chatId: sent.chat.id}
        if (sent.ephemeral_message_id !== undefined) hint.ephemeralId = sent.ephemeral_message_id
        else if (sent.message_id) hint.messageId = sent.message_id
        else return
        // The command finished while the hint was still being sent: clean it up here, once.
        if (stopped) void remove(hint)
        else shown = hint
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
