/**
 * CPU time this thread spends in `run(attempt)`, in ms: the best of up to three runs, stopping
 * at the first one under `ceilingMs`. For specs that pin that hostile input costs linear time
 * (CodeQL js/polynomial-redos and the like): a backtracking or quadratic blowup is CPU on every
 * run, and the ceilings sit far above what the linear code costs.
 *
 * Not wall clock: in `ci.yml`'s `lint-and-test` turbo runs every package's tests at once in one
 * pod, and a descheduled test counts that wait on the wall clock (round 27: 1,177 ms against
 * 1,000 for about 20 ms of work) but mostly not in its own CPU time (#3438). A retry absorbs a
 * garbage collection that landed in one run; a reading of four times the ceiling or more is a
 * blowup, not noise, and is not retried. Each run gets its own `attempt` (0, 1, 2) for work a
 * cache could make cheap the second time.
 *
 * Time spent waiting (I/O, a timer) is not this thread's CPU time, so this bounds the work, never
 * a wait: keep a wall-clock bound (or fake timers) where the wait is what a spec pins.
 */
export function cpuMs(run: (attempt: number) => unknown, ceilingMs: number): number {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = process.threadCpuUsage();
        const result = run(attempt);
        best = Math.min(best, msSince(before));
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') {
            // Only the part before the first `await` ran: a blowup after it would read as cheap.
            throw new TypeError('cpuMs times synchronous work: use cpuMsAsync for a promise');
        }
        if (best < ceilingMs || best >= 4 * ceilingMs) break;
    }
    return best;
}

/**
 * {@link cpuMs} for work behind a promise. Counts only this thread: file and network I/O run
 * elsewhere (libuv's pool, the kernel). Other work this thread does during the await (a timer an
 * earlier test left) is counted too, so it can only raise the reading, never hide a blowup.
 */
export async function cpuMsAsync(
    run: (attempt: number) => Promise<unknown>,
    ceilingMs: number,
): Promise<number> {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = process.threadCpuUsage();
        await run(attempt);
        best = Math.min(best, msSince(before));
        if (best < ceilingMs || best >= 4 * ceilingMs) break;
    }
    return best;
}

function msSince(before: NodeJS.CpuUsage): number {
    const used = process.threadCpuUsage(before);
    return (used.user + used.system) / 1000;
}
