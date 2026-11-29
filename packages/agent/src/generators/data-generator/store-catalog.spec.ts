import type { GenerationRequest } from '@ever-works/plugin';
import { STORE_CATALOG_BRIEF, STORE_DATA_CONFIG, withStoreCatalogBrief } from './store-catalog';

describe('store catalog brief', () => {
    const request: GenerationRequest = {
        name: 'Kiln & Co',
        prompt: '  Handmade stoneware mugs and bowls  ',
        generationMethod: 'create-update',
        config: { max_items: 20 },
        providers: { pipeline: 'standard-pipeline' },
    };

    it("puts the product brief first, then the member's prompt", () => {
        const out = withStoreCatalogBrief(request);
        expect(out.prompt).toBe(`${STORE_CATALOG_BRIEF}\n\nHandmade stoneware mugs and bowls`);
        // Everything else reaches the pipeline untouched, and the input is not mutated.
        expect({ ...out, prompt: request.prompt }).toEqual(request);
        expect(request.prompt).toBe('  Handmade stoneware mugs and bowls  ');
    });

    it('keeps the whole brief inside the part of a long prompt every step reads', () => {
        // The API accepts prompts up to 5000 characters; item generation reads the first 2000.
        const long = withStoreCatalogBrief({ ...request, prompt: 'x'.repeat(5000) }).prompt!;
        expect(long.slice(0, 2000).startsWith(STORE_CATALOG_BRIEF)).toBe(true);
        expect(STORE_CATALOG_BRIEF.length).toBeLessThan(600);
    });

    it('still briefs a request without a prompt', () => {
        expect(withStoreCatalogBrief({ ...request, prompt: undefined }).prompt).toBe(
            STORE_CATALOG_BRIEF,
        );
    });

    it('asks for products with a price as text, never an invented one, and names no sample categories', () => {
        expect(STORE_CATALOG_BRIEF).toContain('one product a customer can buy');
        expect(STORE_CATALOG_BRIEF).toContain(
            "End each description with the product's price as text",
        );
        expect(STORE_CATALOG_BRIEF).toContain('Price on request');
        expect(STORE_CATALOG_BRIEF).toContain('never invent a price');
        // Concrete category names in a prompt can become the store's starting categories.
        expect(STORE_CATALOG_BRIEF).not.toMatch(/such as|like "|e\.g\./i);
    });

    it('labels the items as products for the directory template', () => {
        expect(STORE_DATA_CONFIG).toEqual({ item_name: 'Product', items_name: 'Products' });
    });
});
