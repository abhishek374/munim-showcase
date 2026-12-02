// Ask feature — public surface
//
// The v1 answer components (AnswerCanvas, ProseAnswer, TableAnswer,
// ChartAnswer, ThreadBubble, WorkingSection, AnswerTypeIcon, AnswerActions)
// were exported from here but referenced only by each other; the live page
// renders through AnswerCard. They are gone, along with the Message type they
// were the only users of — the conversation surface types messages as
// StoredMessage from ./api.
export { default as AskPage } from './pages/Ask'
export { AnswerVisual } from './components/AnswerVisual'
export { tableSortStorageKey } from './table-sort'
export { ThinkingSteps } from './components/ThinkingSteps'
export { WaitingNudge, deadlineFromSteps, lastStageAtOf } from './components/WaitingNudge'
export { AskError, useAsk } from './api'
export type { AskAnswer, AskStageEvent, MsgContext } from './api'
export { AskNext, MessageRow } from './components/MessageRow'
export type { StoredMessage } from './api'
