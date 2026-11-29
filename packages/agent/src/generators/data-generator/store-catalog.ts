import type { GenerationRequest, PipelineResult } from '@ever-works/plugin';
import type { IDataConfig } from './data-repository';

/**
 * A `store` Work is a product catalog. It runs the directory item pipeline
 * (whichever pipeline plugin the request names) and is published by the
 * directory template, so its products are ordinary items: name,
 * description, category, tags, source URL and a Markdown body.
 *
 * What makes them products is the brief. Every step reads the request's
 * prompt, so the prompt handed to the pipeline starts with
 * {@link STORE_CATALOG_BRIEF}, followed by the member's prompt. First,
 * because some steps read only the start of a long prompt (item generation
 * keeps 2000 characters). The same text rides `request.itemBrief`, so a
 * pipeline that rewrites the prompt (the standard pipeline's prompt
 * processing drops "categorization instructions") keeps it word for word
 * and only rewrites the member's part. The stored request data
 * (`last_request_data`, `initial_prompt`) keeps the member's own prompt.
 *
 * Prices: the pipeline plugins return no price field, so the brief asks for
 * the price as text at the end of the description, and
 * {@link withStorePrices} copies it into the item's `price` field, which the
 * directory template shows on the card and the item page once its copy has
 * the field (a template without it ignores the key). The text stays in the
 * description too, so a site on a template without the field still shows
 * the price. Payments are out of scope (no checkout).
 */
export const STORE_CATALOG_BRIEF =
    'Product catalog of an online store. Every item is one product a customer can buy (not a company, a website, ' +
    "an article or a tool), named as its seller names it, with the product's own page as its source URL. End " +
    'each description with the product\'s price as text, as the seller states it (for example "Price: $24.00"), ' +
    'or "Price on request" when none is stated; never invent a price. Categories are kinds of product; tags are ' +
    'material, style or use.';

/**
 * The pipeline request of a store: {@link STORE_CATALOG_BRIEF}, then the
 * member's prompt, with the brief also as the request's `itemBrief`.
 */
export function withStoreCatalogBrief(request: GenerationRequest): GenerationRequest {
    const prompt = request.prompt?.trim();
    return {
        ...request,
        prompt: prompt ? `${STORE_CATALOG_BRIEF}\n\n${prompt}` : STORE_CATALOG_BRIEF,
        itemBrief: STORE_CATALOG_BRIEF,
    };
}

/**
 * The data repository's labels for a store (`.works/works.yml`
 * `item_name` / `items_name`), which the directory template uses in page
 * titles and descriptions. Defaults only: written when the repository has
 * no configuration yet, never over a member's own.
 */
export const STORE_DATA_CONFIG: Readonly<Pick<IDataConfig, 'item_name' | 'items_name'>> = {
    item_name: 'Product',
    items_name: 'Products',
};

/** The longest price text kept: the directory template cuts a longer one too. */
const STORE_PRICE_MAX_LENGTH = 40;

/** How much of a description's last line is read: the price is at its very end. */
const PRICE_TAIL_LENGTH = 200;

const LABEL = 'price:';
const ON_REQUEST = 'price on request';

/** Characters that may sit right before "Price" (a sentence or clause boundary). */
const isBoundary = (char: string | undefined) => char === undefined || /[\s.;:,(—–-]/.test(char);

/** Trailing sentence punctuation and closing brackets, with the whitespace around them. */
const stripTrailingPunctuation = (text: string) => text.replace(/[\s.!)\]]+$/, '');

/**
 * A price as stored: whitespace collapsed, trimmed, at most
 * {@link STORE_PRICE_MAX_LENGTH} characters (a longer one is no price), with
 * a digit or a currency sign in it unless it is "Price on request".
 */
export function normalizeStorePrice(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const price = value.replace(/\s+/g, ' ').trim();
    if (!price || Array.from(price).length > STORE_PRICE_MAX_LENGTH) return undefined;
    if (price === 'Price on request') return price;
    return /[\d\p{Sc}]/u.test(price) && !/https?:|www\./i.test(price) ? price : undefined;
}

/**
 * The price a store item's description ends with, as the brief asks for it:
 * `Price: <as the seller states it>` or `Price on request`, on the last line.
 * `undefined` when the description does not end that way (the model did not
 * follow the brief, or the product states no price in another wording); a
 * price is never guessed from anywhere else in the text.
 *
 * Only the last {@link PRICE_TAIL_LENGTH} characters of the last line are
 * read, with `lastIndexOf` rather than a backtracking pattern, so the work is
 * bounded whatever the model returns.
 */
export function storePriceFromDescription(description: unknown): string | undefined {
    if (typeof description !== 'string') return undefined;
    const text = description.trimEnd();
    const line = text.slice(text.lastIndexOf('\n') + 1).slice(-PRICE_TAIL_LENGTH);
    const lower = line.toLowerCase();

    // "… Price on request." / "(Price on request)"
    const tail = stripTrailingPunctuation(lower);
    if (tail.endsWith(ON_REQUEST) && isBoundary(tail[tail.length - ON_REQUEST.length - 1])) {
        return 'Price on request';
    }

    // "… Price: <text>", the last label on the line.
    const at = lower.lastIndexOf(LABEL);
    if (at < 0 || !isBoundary(lower[at - 1])) return undefined;
    let value = line.slice(at + LABEL.length).trim();
    // A closing period or "!" belongs to the sentence ("Price: $24.00." → "$24.00"),
    // a closing bracket only when it closes one opened before the label
    // ("(Price: $25)" → "$25", but "$24 (VAT incl)" stays whole).
    value = value.replace(/[.!\s]+$/, '');
    const unmatched = (value.match(/\)/g)?.length ?? 0) - (value.match(/\(/g)?.length ?? 0);
    if (unmatched > 0 && value.endsWith(')')) value = value.slice(0, -1).replace(/[.!\s]+$/, '');
    if (value.toLowerCase() === 'on request') return 'Price on request';
    // Another sentence after the price ("Price: $24. Ships in two days") means the
    // description does not end with it: no price rather than half a sentence.
    if (/[.!?]\s+\S/.test(value)) return undefined;
    return normalizeStorePrice(value);
}

/**
 * A store's pipeline result with every item's `price` set: a price the
 * pipeline already wrote, normalized ({@link normalizeStorePrice}), or else the
 * one at the end of its description ({@link storePriceFromDescription}). An
 * item with neither gets no `price` key. The input is not mutated.
 */
export function withStorePrices(result: PipelineResult): PipelineResult {
    const items = result.outputs?.items;
    if (!Array.isArray(items) || items.length === 0) return result;
    let changed = false;
    const priced = items.map((item) => {
        const price =
            normalizeStorePrice(item.price) ?? storePriceFromDescription(item.description);
        if (price === item.price) return item;
        changed = true;
        if (price) return { ...item, price };
        const { price: _dropped, ...rest } = item;
        return rest;
    });
    return changed ? { ...result, outputs: { ...result.outputs, items: priced } } : result;
}
