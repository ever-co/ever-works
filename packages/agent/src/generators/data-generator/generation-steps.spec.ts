import { shouldRunWebsiteStep } from './generation-steps';

describe('shouldRunWebsiteStep', () => {
    it('runs the website step when the data repository already held items', () => {
        expect(shouldRunWebsiteStep({ hasExistingItems: true, stats: { newItemsCount: 0 } })).toBe(
            true,
        );
    });

    it('runs it when the run added items', () => {
        expect(shouldRunWebsiteStep({ hasExistingItems: false, stats: { newItemsCount: 3 } })).toBe(
            true,
        );
    });

    it('runs it when a content kind wrote its site copy and no items (a landing page)', () => {
        expect(
            shouldRunWebsiteStep({
                hasExistingItems: false,
                siteContentWritten: true,
                stats: { newItemsCount: 0 },
            }),
        ).toBe(true);
    });

    it.each([
        ['nothing at all', {}],
        ['no items before or after', { hasExistingItems: false, stats: { newItemsCount: 0 } }],
        ['no stats', { hasExistingItems: false, stats: null }],
        ['copy that was not written', { siteContentWritten: false, stats: { newItemsCount: 0 } }],
    ])('skips it with %s', (_label, result) => {
        expect(shouldRunWebsiteStep(result)).toBe(false);
    });
});
