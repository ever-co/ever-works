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

    it("keeps the member's prompt first and adds the product brief after it", () => {
        const out = withStoreCatalogBrief(request);
        expect(out.prompt).toBe(`Handmade stoneware mugs and bowls\n\n${STORE_CATALOG_BRIEF}`);
        // Everything else reaches the pipeline untouched, and the input is not mutated.
        expect({ ...out, prompt: request.prompt }).toEqual(request);
        expect(request.prompt).toBe('  Handmade stoneware mugs and bowls  ');
    });

    it('still briefs a request without a prompt', () => {
        expect(withStoreCatalogBrief({ ...request, prompt: undefined }).prompt).toBe(
            STORE_CATALOG_BRIEF,
        );
    });

    it('asks for products with a price as text, never an invented one', () => {
        expect(STORE_CATALOG_BRIEF).toContain('one product a customer can buy');
        expect(STORE_CATALOG_BRIEF).toContain('ending with its price as text');
        expect(STORE_CATALOG_BRIEF).toContain('Price on request');
        expect(STORE_CATALOG_BRIEF).toContain('never invent a price');
        expect(STORE_CATALOG_BRIEF).toContain('category');
    });

    it('labels the items as products for the directory template', () => {
        expect(STORE_DATA_CONFIG).toEqual({ item_name: 'Product', items_name: 'Products' });
    });
});
