/**
 * Work pause — the WORK PAUSE port for the run dispatch gate.
 *
 * Token + contract only (leaf file, zero imports — the same circular-dep
 * dodge as `run-agent-brake.ts` and `run-kill-switch.ts`).
 * `RunDispatchGateService` consumes it via `@Optional() @Inject(...)`; the
 * implementation (`WorkPauseBrakeService`) is bound to the token by the
 * agent-side AgentsModule.
 *
 * Why the gate: every agent run — Task dispatch, recurring and scheduled
 * Tasks, the self-build fan-out, reviewer and CI-fix runs, resumes and
 * drains — crosses `RunDispatchGateService.admit`. Asking here is what makes
 * a Work's Pause hold every run for that Work without a check at each call
 * site, and makes every future dispatch path inherit it. A held run parks
 * as `work-paused` and is released by Resume (or the sweeper's tick once the
 * Work is running again).
 *
 * Unbound (unit tests, trimmed installs) the middleware passes every run
 * through.
 *
 * FAIL-OPEN at the consumer, like the Work budget and unlike the stop flag
 * and the Agent brake: a Work pause is the owner's cost control, not a safety
 * stop, and a run parked on a read error would wait for a Resume nobody knows
 * to press. A Work the port could read and found paused parks the run.
 */
export interface RunWorkPause {
    /** True ⇒ the run's Work is paused ⇒ park the run. May throw (the run is then admitted). */
    isWorkPaused(workId: string): Promise<boolean>;
}

export const RUN_WORK_PAUSE = 'RUN_WORK_PAUSE' as const;
