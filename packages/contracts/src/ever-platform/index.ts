// Anonymous usage statistics (`ever.stats.v1`): the header names, limits and
// closed key lists of the published contract, the signed-report shape a
// `stats-sink` provider receives, and the operator API's status shapes.
export * from './stats.js';
// Install requests from apps.ever.co: the feed messages a connected
// installation receives under `marketplace_installs` and the status it reports.
export * from './installs.js';
// The connection to Ever Platform as Settings → Ever Platform shows it: the
// connection, an Organization's link and the separately switched parts.
export * from './connection.js';
// The licence and the members of a self-hosted installation: the summary an
// owner or administrator reads, and the rules of the members notice.
export * from './licence.js';
// Ever AI: hosted chat completions Ever Platform pays for, its plugin id, why it
// is not used, and the line Settings → Ever Platform shows.
export * from './ever-ai.js';
