import type { GenerationRequest, PipelineResult } from '@ever-works/plugin';
import {
    STORE_CATALOG_BRIEF,
    STORE_DATA_CONFIG,
    normalizeStorePrice,
    storeDescriptionWithoutPrice,
    storePriceFromDescription,
    withStoreCatalogBrief,
    withStorePrices,
} from './store-catalog';
import { cpuMs } from '../../../test/cpu-time';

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
        // The brief also rides `itemBrief`, so a pipeline that rewrites the prompt keeps it.
        expect(out.itemBrief).toBe(STORE_CATALOG_BRIEF);
        // Everything else reaches the pipeline untouched, and the input is not mutated.
        expect({ ...out, prompt: request.prompt, itemBrief: undefined }).toEqual({
            ...request,
            itemBrief: undefined,
        });
        expect(request).not.toHaveProperty('itemBrief');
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

    it('asks for products with a price on the last line, never an invented one, and names no sample categories', () => {
        expect(STORE_CATALOG_BRIEF).toContain('one product a customer can buy');
        expect(STORE_CATALOG_BRIEF).toContain(
            "End each description with a last line giving the product's price",
        );
        // The line is moved to the price field, so the description proper states no price.
        expect(STORE_CATALOG_BRIEF).toContain("That line becomes the product's price field");
        expect(STORE_CATALOG_BRIEF).toContain('mention no price above it');
        expect(STORE_CATALOG_BRIEF).not.toContain('as text');
        expect(STORE_CATALOG_BRIEF).toContain('Price on request');
        expect(STORE_CATALOG_BRIEF).toContain('never invent a price');
        // Concrete category names in a prompt can become the store's starting categories.
        expect(STORE_CATALOG_BRIEF).not.toMatch(/such as|like "|e\.g\./i);
    });

    it('labels the items as products for the directory template', () => {
        expect(STORE_DATA_CONFIG).toEqual({ item_name: 'Product', items_name: 'Products' });
    });
});

describe('store prices', () => {
    it.each([
        ['A stoneware mug, 350 ml. Price: $24.00', '$24.00', 'A stoneware mug, 350 ml.'],
        ['A stoneware mug, 350 ml. Price: $24.00.', '$24.00', 'A stoneware mug, 350 ml.'],
        ['A stoneware mug. Price: €19,90  ', '€19,90', 'A stoneware mug.'],
        ['Set of four bowls — Price: from $48 per set', 'from $48 per set', 'Set of four bowls'],
        ['A gift card (Price: $25)', '$25', 'A gift card'],
        ['Hand-thrown vase.\nPrice: 1 200 ₽', '1 200 ₽', 'Hand-thrown vase.'],
        ['Hand-thrown vase.\n\nPrice: $40\n', '$40', 'Hand-thrown vase.'],
        ['A custom commission. Price on request.', 'Price on request', 'A custom commission.'],
        ['A custom commission — price on request', 'Price on request', 'A custom commission'],
        ['A custom commission (Price on request)', 'Price on request', 'A custom commission'],
        ['A custom commission. Price: on request', 'Price on request', 'A custom commission.'],
        ['A mug. Price: $24.00!', '$24.00', 'A mug.'],
        ['A kiln. Price: 1,299.00 USD', '1,299.00 USD', 'A kiln.'],
        ['A mug. Price: $24 (VAT incl)', '$24 (VAT incl)', 'A mug.'],
        ['A mug. Price: $24.00 (was $30.00)', '$24.00 (was $30.00)', 'A mug.'],
        ['Great price: lowest in town. Price: $24.00', '$24.00', 'Great price: lowest in town.'],
        // The colon that led into the price goes with it; one in the copy stays.
        ['A mug: Price: $24', '$24', 'A mug'],
        ['Glaze: celadon; Price: $24', '$24', 'Glaze: celadon'],
        // Trailing whitespace after the price does not shift the cut.
        ['A stoneware mug. Price: $24.00 \n\t ', '$24.00', 'A stoneware mug.'],
        [
            `${'A long description. '.repeat(20)}Price: $24.00`,
            '$24.00',
            'A long description. '.repeat(20).trimEnd(),
        ],
    ])(
        'reads the price the brief asks for at the end of %j, and the description without it',
        (description, price, rest) => {
            expect(storePriceFromDescription(description)).toBe(price);
            expect(storeDescriptionWithoutPrice(description)).toBe(rest);
        },
    );

    it('keeps a description that is nothing but the price (a product keeps a description)', () => {
        expect(storePriceFromDescription('Price: $24.00')).toBe('$24.00');
        expect(storeDescriptionWithoutPrice('Price: $24.00')).toBeUndefined();
        expect(storeDescriptionWithoutPrice('(Price on request)')).toBeUndefined();
    });

    it.each([
        ['no price at all', 'A stoneware mug, 350 ml.'],
        ['a price that is not at the end', 'A mug. Price: $24.00. Ships in two days.'],
        ['a word that only contains "price"', 'Great value for the price'],
        ['an empty price', 'A stoneware mug. Price:'],
        ['a value over 40 characters', `A mug. Price: $${'9'.repeat(45)}`],
        ['words, not a price', 'A mug. Price: very reasonable'],
        ['a placeholder', 'A mug. Price: N/A'],
        ['an address', 'A mug. Price: https://kiln.example/mug'],
        [
            'a label on the line before',
            'A mug. Price:' + String.fromCharCode(10) + 'Ships worldwide',
        ],
        [
            'a label with only blank lines after it',
            'Price:' + String.fromCharCode(10).repeat(2) + 'Our studio is in Leeds',
        ],
        ['not text', 42],
        ['nothing', undefined],
    ])('finds no price in %s, and leaves the description alone', (_label, description) => {
        expect(storePriceFromDescription(description)).toBeUndefined();
        expect(storeDescriptionWithoutPrice(description)).toBeUndefined();
    });

    it('reads any model output in bounded time (no backtracking on long whitespace)', () => {
        const nl = String.fromCharCode(10);
        const hostile = [
            `price:${' '.repeat(50_000)}${nl}foo${nl}bar`,
            'price: '.repeat(20_000),
            `${'x '.repeat(30_000)}Price: $24.00`,
            // A long run of separators in front of the price, after a word.
            `${' '.repeat(50_000)}x${' — '.repeat(30_000)}Price: $24.00`,
        ];
        const ceilingMs = 500;
        const readAll = () => {
            for (const text of hostile) {
                storePriceFromDescription(text);
                storeDescriptionWithoutPrice(text);
            }
        };
        expect(cpuMs(readAll, ceilingMs)).toBeLessThan(ceilingMs);
        expect(storePriceFromDescription(hostile[2])).toBe('$24.00');
        expect(storeDescriptionWithoutPrice(hostile[3])).toBe(`${' '.repeat(50_000)}x`);
    });

    it('normalizes a price a pipeline returned, and refuses one that is not a price', () => {
        expect(normalizeStorePrice('  $24.00 ')).toBe('$24.00');
        expect(normalizeStorePrice('from  $9' + String.fromCharCode(10) + 'a month')).toBe(
            'from $9 a month',
        );
        expect(normalizeStorePrice('Price on request')).toBe('Price on request');
        for (const value of [
            '',
            '   ',
            'N/A',
            'cheap',
            `$${'9'.repeat(45)}`,
            24,
            null,
            undefined,
        ]) {
            expect(normalizeStorePrice(value)).toBeUndefined();
        }
    });

    const resultOf = (items: Array<Record<string, unknown>>): PipelineResult =>
        ({
            success: true,
            outputs: { items, categories: [], tags: [], collections: [], brands: [] },
            duration: 1,
            stepsCompleted: 1,
            totalSteps: 1,
        }) as unknown as PipelineResult;

    it('moves each product price from the end of its description into its `price` field', () => {
        const mug = {
            name: 'Mug',
            description: 'A mug. Price: $24.00',
            source_url: 'https://kiln.example/mug',
        };
        const bowl = {
            name: 'Bowl',
            description: 'A bowl with no stated price.',
            source_url: 'https://kiln.example/bowl',
        };
        const input = resultOf([mug, bowl]);

        const out = withStorePrices(input);

        expect(out.outputs.items).toEqual([
            { ...mug, description: 'A mug.', price: '$24.00' },
            bowl,
        ]);
        expect(out.outputs.items[1]).not.toHaveProperty('price');
        // The input is not mutated.
        expect(mug).not.toHaveProperty('price');
        expect(mug.description).toBe('A mug. Price: $24.00');
        expect(input.outputs.items[0]).toBe(mug);
    });

    it('keeps a price a pipeline already wrote, still taking the price off the description', () => {
        const priced = { name: 'Mug', description: 'A mug. Price: $24.00', price: '$22.00' };
        expect(withStorePrices(resultOf([priced])).outputs.items).toEqual([
            { name: 'Mug', description: 'A mug.', price: '$22.00' },
        ]);
    });

    it('returns the same result when nothing changes', () => {
        const done = { name: 'Mug', description: 'A mug.', price: '$22.00' };
        const plain = { name: 'Bowl', description: 'A bowl.' };
        const input = resultOf([done, plain]);
        expect(withStorePrices(input)).toBe(input);
        const empty = resultOf([]);
        expect(withStorePrices(empty)).toBe(empty);
    });

    it('keeps a description that is only a price as it is, and still prices the product', () => {
        const bare = { name: 'Mug', description: 'Price: $24.00' };
        expect(withStorePrices(resultOf([bare])).outputs.items).toEqual([
            { name: 'Mug', description: 'Price: $24.00', price: '$24.00' },
        ]);
    });

    it("replaces a pipeline price that is not a price with the description's, and drops it when there is none", () => {
        const blank = { name: 'Mug', description: 'A mug. Price: $24.00', price: '   ' };
        const junk = { name: 'Bowl', description: 'A bowl.', price: 'N/A' };
        const out = withStorePrices(resultOf([blank, junk]));
        expect(out.outputs.items[0]).toEqual({ ...blank, description: 'A mug.', price: '$24.00' });
        expect(out.outputs.items[1]).toEqual({ name: 'Bowl', description: 'A bowl.' });
    });
});
