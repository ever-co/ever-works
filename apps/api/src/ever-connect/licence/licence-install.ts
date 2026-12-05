type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether Ever operates this installation (Ever Works cloud), where the
 * licence summary shows nothing: a cloud plan has seats of its own.
 *
 * Read from what the installation declares, never guessed from a host name:
 *
 * 1. `EVER_INSTALL_SOURCE=cloud`. The declared install source: the value the
 *    anonymous statistics report as `install_source`, the one that makes
 *    Settings say "managed by Ever Cloud", and the one a connect sends as
 *    `kind: cloud`. Ever's own deployments set it; a self-hosted installation
 *    leaves it unset (`self-hosted`).
 * 2. `SUBSCRIPTIONS_ENABLED=true`. The plan and seat system is on, so the
 *    Billing page already tells the owner how many seats the plan has, and a
 *    second number about members would contradict it. It is `false` in every
 *    self-hosting file of the repository.
 * 3. Demo mode (`DEMO`): a public demo is not somebody's installation.
 *
 * Any one is enough. Wrongly answering "cloud" only hides a suggestion;
 * wrongly answering "self-hosted" would show a licence notice to a cloud
 * customer, so the three are joined with OR.
 */
export function isEverOperatedInstall(env: Env = process.env): boolean {
    if (env.EVER_INSTALL_SOURCE?.trim().toLowerCase() === 'cloud') return true;
    if (env.SUBSCRIPTIONS_ENABLED === 'true') return true;
    return ['true', '1', 'yes'].includes((env.DEMO ?? '').trim().toLowerCase());
}
