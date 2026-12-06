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
 * the price on the last line of the description, and
 * {@link withStorePrices} moves it into the item's `price` field, which the
 * directory template (`classic`, directory-web-template#1233) shows on the
 * card and the item page. The description is stored without it, so a site
 * does not show the price twice. Payments are out of scope (no checkout).
 */
export const STORE_CATALOG_BRIEF =
    'Product catalog of an online store. Every item is one product a customer can buy (not a company, a website, ' +
    "an article or a tool), named as its seller names it, with the product's own page as its source URL. End " +
    'each description with a last line giving the product\'s price as the seller states it ("Price: $24.00"), ' +
    'or "Price on request" when none is stated; never invent a price. That line becomes the product\'s price ' +
    'field, so mention no price above it. Categories are kinds of product; tags are material, style or use.';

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
    return readStorePriceSuffix(description)?.price;
}

/**
 * The price a description ends with ({@link storePriceFromDescription}) and
 * where that price text starts in the description: the "Price" of
 * `Price: <text>` or of `Price on request`.
 */
function readStorePriceSuffix(description: unknown): { price: string; start: number } | undefined {
    if (typeof description !== 'string') return undefined;
    const text = description.trimEnd();
    const lineStart = text.lastIndexOf('\n') + 1;
    // The line is read from its last PRICE_TAIL_LENGTH characters, which start
    // this far into the description.
    const offset = lineStart + Math.max(0, text.length - lineStart - PRICE_TAIL_LENGTH);
    const line = text.slice(offset);
    const lower = line.toLowerCase();

    // "… Price on request." / "(Price on request)"
    const tail = stripTrailingPunctuation(lower);
    const onRequestAt = tail.length - ON_REQUEST.length;
    if (tail.endsWith(ON_REQUEST) && isBoundary(tail[onRequestAt - 1])) {
        return { price: 'Price on request', start: offset + onRequestAt };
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
    if (value.toLowerCase() === 'on request') {
        return { price: 'Price on request', start: offset + at };
    }
    // Another sentence after the price ("Price: $24. Ships in two days") means the
    // description does not end with it: no price rather than half a sentence.
    if (/[.!?]\s+\S/.test(value)) return undefined;
    const price = normalizeStorePrice(value);
    return price ? { price, start: offset + at } : undefined;
}

/**
 * A separator left in front of a removed price: whitespace or a clause mark
 * that led into it ("A mug — Price: $24", "A gift card (Price: $25)"). A
 * sentence's own closing mark stays ("A mug. Price: $24" → "A mug.").
 */
const isSeparator = (char: string) => /[\s(,;:—–-]/u.test(char);

/**
 * The description without the price it ends with, or `undefined` when it
 * ends with no price ({@link readStorePriceSuffix}) or is nothing but the
 * price (a product keeps a description). The separators are walked back one
 * character at a time rather than matched with a `…+$` pattern, which
 * backtracks over a long run of them.
 */
export function storeDescriptionWithoutPrice(description: unknown): string | undefined {
    const suffix = readStorePriceSuffix(description);
    if (!suffix) return undefined;
    // `suffix.start` indexes the description without its trailing whitespace,
    // the text `readStorePriceSuffix` reads; cut that same text.
    const text = (description as string).trimEnd();
    let end = suffix.start;
    while (end > 0 && isSeparator(text[end - 1])) end--;
    const rest = text.slice(0, end);
    return /[\p{L}\p{N}]/u.test(rest) ? rest : undefined;
}

/**
 * A store's pipeline result with every item's `price` set and its
 * description without the price: a price the pipeline already wrote,
 * normalized ({@link normalizeStorePrice}), or else the one at the end of its
 * description ({@link storePriceFromDescription}). The price at the end of a
 * description is removed from it either way
 * ({@link storeDescriptionWithoutPrice}): the template shows the field, so it
 * would show the price twice. An item with no price gets no `price` key. The
 * input is not mutated.
 */
export function withStorePrices(result: PipelineResult): PipelineResult {
    const items = result.outputs?.items;
    if (!Array.isArray(items) || items.length === 0) return result;
    let changed = false;
    const priced = items.map((item) => {
        const price =
            normalizeStorePrice(item.price) ?? storePriceFromDescription(item.description);
        const description = storeDescriptionWithoutPrice(item.description) ?? item.description;
        if (price === item.price && description === item.description) return item;
        changed = true;
        const { price: _dropped, ...rest } = item;
        return price ? { ...rest, description, price } : { ...rest, description };
    });
    return changed ? { ...result, outputs: { ...result.outputs, items: priced } } : result;
}
