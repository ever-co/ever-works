// The generators are doubled below; only their DI tokens are imported.
jest.mock('@src/generators/data-generator/data-generator.service', () => ({
    DataGeneratorService: class DataGeneratorService {},
}));
jest.mock('@src/generators/markdown-generator/markdown-generator.service', () => ({
    MarkdownGeneratorService: class MarkdownGeneratorService {},
}));
jest.mock('@src/generators/website-generator/website-generator.service', () => ({
    WebsiteGeneratorService: class WebsiteGeneratorService {},
}));
jest.mock('@src/generators/website-generator/website-update.service', () => ({
    WebsiteUpdateService: class WebsiteUpdateService {},
}));

import { WorkGenerationService } from '../work-generation.service';
import type { Work } from '../../entities/work.entity';
import type { User } from '../../entities/user.entity';

/**
 * The website step of a generation runs when the data step wrote something the
 * website shows: items, or — for a landing page, which has no items — site
 * copy (`siteContentWritten`). Exercised on `executeGenerationPipeline` alone,
 * with the three generators doubled.
 */
describe('WorkGenerationService: the website step follows what the data step wrote', () => {
    const work = { id: 'work-1', slug: 'acre' } as Work;
    const user = { id: 'user-1' } as User;
    const dto = { generation_method: 'create-update' } as never;

    function serviceWith(generated: Record<string, unknown>) {
        const dataGenerator = {
            initialize: jest.fn().mockResolvedValue({
                success: true,
                prUpdate: null,
                stats: { newItemsCount: 0, updatedItemsCount: 0, totalItemsCount: 0 },
                hasExistingItems: false,
                warnings: [],
                ...generated,
            }),
        };
        const markdownGenerator = { initialize: jest.fn().mockResolvedValue(undefined) };
        const websiteGenerator = { initialize: jest.fn().mockResolvedValue(undefined) };
        const service = Object.assign(Object.create(WorkGenerationService.prototype), {
            dataGenerator,
            markdownGenerator,
            websiteGenerator,
            logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() },
        }) as WorkGenerationService;
        const run = () =>
            (
                service as unknown as {
                    executeGenerationPipeline: (...args: unknown[]) => Promise<void>;
                }
            ).executeGenerationPipeline(
                work,
                user,
                dto,
                { triggeredBy: 'manual' },
                { stats: null },
            );
        return { run, markdownGenerator, websiteGenerator };
    }

    it('generates the website of a landing page (site copy, no items)', async () => {
        const { run, markdownGenerator, websiteGenerator } = serviceWith({
            siteContentWritten: true,
        });
        await run();
        expect(websiteGenerator.initialize).toHaveBeenCalledTimes(1);
        expect(markdownGenerator.initialize).not.toHaveBeenCalled();
    });

    it('generates it when items were written, as before', async () => {
        const { run, markdownGenerator, websiteGenerator } = serviceWith({
            stats: { newItemsCount: 2, updatedItemsCount: 0, totalItemsCount: 2 },
        });
        await run();
        expect(markdownGenerator.initialize).toHaveBeenCalledTimes(1);
        expect(websiteGenerator.initialize).toHaveBeenCalledTimes(1);
    });

    it('skips it when nothing was written, as before', async () => {
        const { run, websiteGenerator } = serviceWith({});
        await run();
        expect(websiteGenerator.initialize).not.toHaveBeenCalled();
    });
});
