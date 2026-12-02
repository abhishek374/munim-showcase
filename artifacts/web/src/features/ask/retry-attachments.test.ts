import { describe, expect, it } from "vitest"
import {
  attachmentsForFailedRequestRetry,
  attachmentsForStoredResponseRetry,
  canRetryResponse,
  latestResponseRetryTarget,
  shouldBypassComposerForResponseRetry,
} from "./retry-attachments"

const attachmentA = {
  objectPath: "ask/thread-a/report.csv",
  name: "thread-a.csv",
  mimeType: "text/csv",
  size: 100,
}
const attachmentB = {
  objectPath: "ask/thread-b/photo.png",
  name: "thread-b.png",
  mimeType: "image/png",
  size: 200,
}

describe("retry attachments", () => {
  it("uses thread B's persisted attachment after opening B from an attachment-bearing thread A", () => {
    const failedInThreadA = attachmentsForFailedRequestRetry({
      question: "Question from thread A",
      failedQuestion: "Question from thread A",
      failedAttachments: [attachmentA],
    })

    const retryInThreadB = attachmentsForStoredResponseRetry({
      attachments: [attachmentB],
    })

    expect(failedInThreadA).toEqual([attachmentA])
    expect(retryInThreadB).toEqual([attachmentB])
    expect(retryInThreadB).not.toContain(attachmentA)
  })

  it("does not offer an old answer's retry after a newer failed turn starts", () => {
    const target = latestResponseRetryTarget([
      { id: "user-b", role: "user", text: "Question from thread B", attachments: [attachmentB] },
      { id: "answer-b", role: "munim", text: "Answer B", answer: {} },
    ] as never)

    expect(
      canRetryResponse({
        target,
        askInThisThread: false,
        errInThisThread: true,
        lastQuestion: "A newer question that failed",
        answerReadyForLastQuestion: false,
      }),
    ).toBe(false)
  })

  it("bypasses a draft composer when retrying a completed response", () => {
    expect(shouldBypassComposerForResponseRetry([attachmentB])).toBe(true)
    expect(shouldBypassComposerForResponseRetry([])).toBe(true)
    expect(shouldBypassComposerForResponseRetry(undefined)).toBe(false)
  })
})