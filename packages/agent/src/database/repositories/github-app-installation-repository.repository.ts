import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { GitHubAppInstallationRepository as GitHubAppInstallationRepositoryEntity } from '../../entities/github-app-installation-repository.entity';
export type GitHubAppRepositoryRecord = {
    githubRepoId: string;
    owner: string;
    repo: string;
    fullName: string;
    isPrivate: boolean;
    defaultBranch?: string | null;
    selected?: boolean;
};

@Injectable()
export class GitHubAppInstallationRepoRepository {
    constructor(
        @InjectRepository(GitHubAppInstallationRepositoryEntity)
        private readonly repository: Repository<GitHubAppInstallationRepositoryEntity>,
    ) {}

    async listForInstallation(
        installationEntityId: string,
    ): Promise<GitHubAppInstallationRepositoryEntity[]> {
        return this.repository.find({
            where: { installationEntityId },
            order: {
                fullName: 'ASC',
            },
        });
    }

    async findById(id: string): Promise<GitHubAppInstallationRepositoryEntity | null> {
        return this.repository.findOne({
            where: { id },
        });
    }

    /**
     * Every installation snapshot row for `owner/repo`, matched
     * CASE-INSENSITIVELY.
     *
     * GitHub repository names are case-insensitive, but `fullName` is
     * stored verbatim from GitHub's `full_name` (see
     * `GitHubAppSyncService`), so the column holds whatever casing the
     * repository declares — `Ever-Works/Directory-Web-Template` as readily
     * as `ever-works/ever-works`. A plain `where: { fullName }` is an exact
     * varchar comparison, which is case-SENSITIVE on Postgres.
     *
     * That mattered: the fleet's scoped push credential normalizes the
     * repositories it wants to lower case before asking, so any repository
     * with an upper-case character in its name resolved to ZERO rows, the
     * scope came back `push-scope-unresolved`, and the planner refused the
     * Task at plan time — indistinguishably from a repository no
     * installation covers — silently removing fleet execution for an
     * entire class of repositories the installation did in fact cover.
     *
     * `LOWER(...)` on both sides rather than a `citext` column or a
     * functional index: this is a small per-installation table read once
     * per plan, and changing the column type is a migration every
     * deployment would have to take for no other benefit.
     */
    async findByFullName(fullName: string): Promise<GitHubAppInstallationRepositoryEntity[]> {
        return this.repository
            .createQueryBuilder('installationRepository')
            .where('LOWER(installationRepository.fullName) = LOWER(:fullName)', { fullName })
            .orderBy('installationRepository.createdAt', 'DESC')
            .getMany();
    }

    /**
     * Every installation snapshot row for the GitHub repository with this numeric
     * id. An id is an identity (a name is not: it changes on rename and transfer),
     * and it is global across the deployment — the caller filters by who controls
     * the installation. An empty id matches nothing (TypeORM would drop an
     * `undefined` where-value and answer for SOME row).
     */
    async findByGithubRepoId(
        githubRepoId: string,
    ): Promise<GitHubAppInstallationRepositoryEntity[]> {
        if (!githubRepoId) return [];
        return this.repository.find({
            where: { githubRepoId },
            order: { createdAt: 'DESC' },
        });
    }

    /**
     * Bring every snapshot row of one GitHub repository up to its new name, keyed by
     * the numeric repository id (a name changes on rename and transfer; the id does
     * not). Returns how many rows were updated. An empty id matches nothing.
     */
    async renameByGithubRepoId(
        githubRepoId: string,
        names: { owner: string; repo: string; fullName: string },
    ): Promise<number> {
        if (!githubRepoId) return 0;
        const result = await this.repository.update(
            { githubRepoId },
            { owner: names.owner, repo: names.repo, fullName: names.fullName },
        );
        return result.affected ?? 0;
    }

    async replaceForInstallation(
        installationEntityId: string,
        repositories: GitHubAppRepositoryRecord[],
    ): Promise<GitHubAppInstallationRepositoryEntity[]> {
        return this.repository.manager.transaction(async (manager) => {
            const transactionalRepository = manager.getRepository(
                GitHubAppInstallationRepositoryEntity,
            );

            await transactionalRepository.delete({ installationEntityId });

            if (repositories.length === 0) {
                return [];
            }

            const entities = repositories.map((repositoryRecord) =>
                transactionalRepository.create({
                    installationEntityId,
                    githubRepoId: repositoryRecord.githubRepoId,
                    owner: repositoryRecord.owner,
                    repo: repositoryRecord.repo,
                    fullName: repositoryRecord.fullName,
                    isPrivate: repositoryRecord.isPrivate,
                    defaultBranch: repositoryRecord.defaultBranch ?? null,
                    selected: repositoryRecord.selected ?? true,
                }),
            );

            return transactionalRepository.save(entities);
        });
    }
}
