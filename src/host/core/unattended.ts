// The decision policy of an unattended Run, and the answerer that enforces it
// (issue #221). A Run has no human at the other end: nobody is watching its
// Session, so a question can never be answered by the user it asks. The policy
// is stated once here — `worker-prompt.js` renders it into every Run prompt,
// including the fixed section an operator cannot edit away — and the plugin
// claims every `ask_user_question` of a plugin-owned Run to hand it back to the
// Worker. That reply never picks an option and never approves anything (issue
// #221 keeps business decisions with the user); it only removes the possibility
// of a Run blocked waiting.
import type { SessionRegistryPort } from './ports.ts'

/**
 * What an unattended Run settles itself, and how. Shared by the fixed prompt
 * section, the editable default Worker prompt and the fixed reply, so the three
 * statements of the same policy cannot drift apart.
 */
export const DECIDE_TRADE_OFFS = 'Decide implementation trade-offs yourself from the project AGENTS.md, '
  + '`GLOSSARY.md`, `docs/adr/`, the existing code and its conventions, and primary sources such as the upstream '
  + 'project\'s own source and documentation. At a trade-off prefer the smallest change that fits the existing model '
  + 'and is easiest to revert, and record the reason in the commit message, the pull request description or an ADR.'

/**
 * What stops an unattended Run, and how the Worker reports it. Shared with the
 * fixed prompt section and the fixed reply, as {@link DECIDE_TRADE_OFFS} is.
 */
export const STOP_FOR_USER_ONLY = 'Stop only for something only the user can supply or decide (a business '
  + 'requirement, an external credential or account, an irreversible operation, or a permission grant): call '
  + '`superagent_report` with status "needs_human" (or "waiting" when the answer unblocks you) and list the options, '
  + 'your recommendation and the consequences in `summary` and `next`.'

/**
 * The fixed reply given to a question that an unattended Run asks. It is
 * deliberately an instruction, not an answer: the plugin has no authority to
 * choose for the user.
 */
export const UNATTENDED_QUESTION_REPLY = 'No user is present: this Run is unattended and the plugin answers its '
  + `questions itself. Do not wait for an answer and do not ask again. ${DECIDE_TRADE_OFFS} ${STOP_FOR_USER_ONLY}`

/** One question of a request; only its id is echoed back. */
export interface UnattendedQuestion {
  id: string
}

/** One answer item, as the host takes it: no selection, and the fixed reply. */
export interface UnattendedAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

/** The answer batch the host takes as one question request's result. */
export interface UnattendedAnswerBatch {
  answers: UnattendedAnswerItem[]
}

/** The `user-questions/request` fields this answerer reads. */
export interface UnattendedQuestionRequest {
  agent?: { id?: string } | null
  questions?: UnattendedQuestion[] | null
}

/** The waterfall listener returned by {@link createUnattendedAnswerer}. */
export type UnattendedAnswerer = (
  request: UnattendedQuestionRequest | null | undefined,
  next: () => Promise<UnattendedAnswerBatch>,
) => UnattendedAnswerBatch | Promise<UnattendedAnswerBatch>

/**
 * The answer batch for one unattended question request. No option is selected
 * and no approval is granted, so an approval-intent question reads as "not
 * approved" instead of granting a permission the user never gave.
 * @param questions - the questions of one `user-questions/request`.
 * @returns one answer item per question, each with no selection and
 *   the fixed reply.
 */
export function answerUnattendedQuestions(questions: readonly UnattendedQuestion[]): UnattendedAnswerBatch {
  return {
    answers: questions.map(question => ({
      id: question.id,
      selected: [],
      custom: UNATTENDED_QUESTION_REPLY,
    })),
  }
}

/** What {@link createUnattendedAnswerer} is built with. */
export interface UnattendedAnswererInput {
  sessions: SessionRegistryPort
  log?: (line: string) => void
}

/**
 * Build the `user-questions/request` waterfall listener that answers the
 * questions of an unattended Run and leaves every other question alone.
 * @param input - the plugin's Session registry and log sink.
 * @param input.sessions - the plugin's Session registry; a Run is
 *   registered with its `run`, while an IM conversation Session (attended,
 *   issue #196) carries only its inbound key.
 * @param [input.log] - operator-visible log sink, so an attempt to
 *   ask is not silent.
 * @returns a listener to register with `prepend`, so it answers before
 *   any host answerer that would wait for a human.
 */
export function createUnattendedAnswerer({
  sessions, log = () => {},
}: UnattendedAnswererInput): UnattendedAnswerer {
  return function unattendedAnswerer(request, next) {
    const agent = request?.agent
    if (!agent) return next()
    const entry = sessions.get(String(agent.id))
    // Only the plugin's own Runs are unattended. An IM conversation is
    // registered with `inboundKey` and no `run`: it is attended, and its
    // restate-and-confirm flow keeps waiting for the user.
    if (!entry?.run) return next()
    const questions = Array.isArray(request?.questions) ? request.questions : []
    if (questions.length === 0) return next()
    log(`unattended question answered by the plugin: session ${agent.id} run ${entry.run.runId}`)
    return answerUnattendedQuestions(questions)
  }
}
