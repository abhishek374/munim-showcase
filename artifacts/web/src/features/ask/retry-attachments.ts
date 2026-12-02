import type { AttachmentMeta, StoredMessage } from "./api"

export interface ResponseRetryTarget {
  answerMessageId: string
  question: string
  attachments: AttachmentMeta[]
}

/**
 * Bind response retry to the persisted user message that immediately precedes
 * the latest completed answer. A later user turn means this answer is no
 * longer the retry target.
 */
export function latestResponseRetryTarget(messages: StoredMessage[]): ResponseRetryTarget | null {
  const answerIndex = messages.findLastIndex((message) => message.role === "munim" && Boolean(message.answer))
  if (answerIndex < 0) return null
  if (messages.slice(answerIndex + 1).some((message) => message.role === "user")) return null

  const userMessage = messages
    .slice(0, answerIndex)
    .findLast((message) => message.role === "user")
  const answerMessage = messages[answerIndex]
  if (!userMessage?.text.trim() || !answerMessage) return null

  return {
    answerMessageId: answerMessage.id,
    question: userMessage.text,
    attachments: attachmentsForStoredResponseRetry(userMessage),
  }
}

/**
 * A live newer turn, including an unpersisted failed request, makes the older
 * response's retry stale. On reload there is no live question, so persisted
 * user/answer pairing remains enough to offer retry.
 */
export function canRetryResponse({
  target,
  askInThisThread,
  errInThisThread,
  lastQuestion,
  answerReadyForLastQuestion,
}: {
  target: ResponseRetryTarget | null
  askInThisThread: boolean
  errInThisThread: boolean
  lastQuestion: string
  answerReadyForLastQuestion: boolean
}): boolean {
  return Boolean(
    target &&
      !askInThisThread &&
      !errInThisThread &&
      (!lastQuestion || answerReadyForLastQuestion),
  )
}

/**
 * A completed response is retried from its persisted user message. This must
 * never consult in-memory attachments from another open conversation.
 */
export function attachmentsForStoredResponseRetry(
  userMessage: Pick<StoredMessage, "attachments"> | undefined,
): AttachmentMeta[] {
  return userMessage?.attachments ?? []
}

/**
 * Failed requests have no stored user message yet, so only their own
 * conversation's in-memory attachment list is eligible for retry.
 */
export function attachmentsForFailedRequestRetry({
  question,
  failedQuestion,
  failedAttachments,
}: {
  question: string
  failedQuestion: string
  failedAttachments: AttachmentMeta[]
}): AttachmentMeta[] {
  return question === failedQuestion ? failedAttachments : []
}

/** Response retries intentionally leave a draft composer untouched. */
export function shouldBypassComposerForResponseRetry(
  responseRetryAttachments: AttachmentMeta[] | undefined,
): boolean {
  return responseRetryAttachments !== undefined
}