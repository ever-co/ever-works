/**
 * The data sync saw a Work's data repository default branch at a commit it
 * had not synced yet: a pull request into it merged, the member pushed to it,
 * or a generation wrote it. Emitted by {@link DataSyncService} whatever the
 * markdown render then does, for consumers that act on the data itself (a
 * site that builds from its data repository needs a new build).
 */
export class DataRepositoryChangedEvent {
    static readonly EVENT_NAME = 'work.data-repository.changed';

    constructor(
        readonly workId: string,
        /** The data repository's default-branch HEAD the sync read. */
        readonly headSha: string,
    ) {}
}
