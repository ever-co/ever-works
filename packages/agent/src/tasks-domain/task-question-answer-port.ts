/**
 * A Task chat message as the answer to the run's parked owner question.
 *
 * When a run stops with "Paused with a question for the owner" it is parked
 * (`completed` + `awaitingInput`) and an Inbox question is filed. The Task page's
 * chat is where the owner naturally answers, so `TaskChatService` offers a
 * person's message to this port first.
 *
 * Same posture as `run-steering-port.ts`: the interface + token live on the
 * consumer's side of the boundary; the implementation is `InboxService
 * .answerParkedTaskQuestion` — the SAME reply path the Inbox uses (compare-and-set
 * claim, resume with the question folded in, answered-question trail) — bound by
 * the api-side `@Global()` InboxApiModule through a lazy `ModuleRef` factory
 * (InboxService sits in a provider cycle, see that module).
 *
 * When the token is unbound (unit tests, installs without the api layer) the
 * chat behaves exactly as before: the message is stored, nothing else.
 */
export const TASK_QUESTION_ANSWER_PORT = 'TASK_QUESTION_ANSWER_PORT' as const;

export interface TaskQuestionAnswerInput {
    taskId: string;
    /** The poster. Only the owner of the Inbox question may answer it. */
    userId: string;
    /** The chat message, taken verbatim as the answer. */
    text: string;
    /**
     * Ids of the agents the message @mentions. Empty, or including the agent that asked,
     * answers the question; a message that mentions only other agents does not.
     */
    mentionedAgentIds?: readonly string[];
}

export interface TaskQuestionAnswerOutcome {
    /** The question was open and this message won the claim: it is answered now. */
    answered: boolean;
    /** The answer reached a run: resumed, queued behind the dispatch gate, or injected. */
    delivered: boolean;
    /** The agent that asked (`answered` only). */
    agentId?: string | null;
    /** The run the answer started or steered (`delivered` only). */
    runId?: string;
    /**
     * The message WOULD have answered the open question (everything else checked out) but is
     * longer than the reply limit, so it was not sent as the answer and the question is still
     * open. Never set together with `answered`. The caller tells the person.
     */
    tooLong?: boolean;
    /** The reply limit in characters (`tooLong` only). */
    limit?: number;
    /**
     * The message was for the open question but routing the answer failed (the Inbox reply threw
     * and released its claim): nothing was answered and the question is normally still open in
     * the Inbox. Never set together with `answered` or `tooLong`. The caller tells the person.
     */
    routingFailed?: boolean;
}

export interface TaskQuestionAnswerPort {
    /**
     * Answer the Task's parked question with a chat message, or report
     * `answered: false` — no parked question, already answered, not the poster's to
     * answer, a live or review run, or another agent was addressed. Never throws for
     * those; an unexpected failure may throw and the caller keeps the message stored.
     */
    answerParkedQuestion(input: TaskQuestionAnswerInput): Promise<TaskQuestionAnswerOutcome>;
}
