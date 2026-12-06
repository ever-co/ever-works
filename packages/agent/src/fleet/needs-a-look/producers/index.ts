// Computer health (FL-03) — the "needs a look" producers. They register
// into FL-01's registry (`NeedsALookService`) through the
// `NEEDS_A_LOOK_PRODUCERS` token that `FleetModule` binds to this list.
export * from './agent-not-ready.producer';
export * from './consent-missing.producer';
export * from './disk-low.producer';
export * from './helper-untrusted.producer';
export * from './node-quarantined.producer';
export * from './node-throttled.producer';
export * from './node-upgrade-required.producer';
export * from './run-failed.producer';

import { AgentNotReadyProducer } from './agent-not-ready.producer';
import { ConsentMissingProducer } from './consent-missing.producer';
import { DiskLowProducer } from './disk-low.producer';
import { HelperUntrustedProducer } from './helper-untrusted.producer';
import { NodeQuarantinedProducer } from './node-quarantined.producer';
import { NodeThrottledProducer } from './node-throttled.producer';
import { NodeUpgradeRequiredProducer } from './node-upgrade-required.producer';
import { RunFailedProducer } from './run-failed.producer';

/** FL-03's producers, in the order the module registers them. */
export const FL03_NEEDS_A_LOOK_PRODUCERS = [
    DiskLowProducer,
    NodeThrottledProducer,
    NodeQuarantinedProducer,
    ConsentMissingProducer,
    HelperUntrustedProducer,
    AgentNotReadyProducer,
] as const;

/** FL-02's producer (node link & runtime foundations): the version floor. */
export const FL02_NEEDS_A_LOOK_PRODUCERS = [NodeUpgradeRequiredProducer] as const;

/**
 * Producers that read the job history rather than the computer's own report:
 * `run-failed`. They inject `FleetJobRepository`, so unlike FL-03's they are
 * not constructed without arguments.
 */
export const FLEET_JOB_NEEDS_A_LOOK_PRODUCERS = [RunFailedProducer] as const;
