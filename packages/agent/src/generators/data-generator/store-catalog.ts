import type { GenerationRequest } from '@ever-works/plugin';
import type { IDataConfig } from './data-repository';

/**
 * A `store` Work is a product catalog. It runs the directory item pipeline
 * (whichever pipeline plugin the request names) and is published by the
 * directory template, so its products are ordinary items: name,
 * description, category, tags, source URL and a Markdown body.
 *
 * What makes them products is the brief: the pipeline plugins take no
 * item-type setting, but every step reads the request's prompt, so the
 * member's prompt is followed by {@link STORE_CATALOG_BRIEF}. It is added
 * only to the request handed to the pipeline; the stored request data
 * (`last_request_data`, `initial_prompt`) keeps the member's own prompt.
 *
 * Prices: the `classic` template renders no price field for an item, so the
 * price is written as text at the end of the description, where every card
 * and detail page shows it. Payments are out of scope (no checkout).
 */
export const STORE_CATALOG_BRIEF = [
    'This Work is the product catalog of an online store. Every item is one product a customer can buy, not a company, a website, an article or a tool listing.',
    'For each product:',
    "- name: the product's own name, as the seller names it;",
    '- description: one or two sentences on what it is and who it is for, ending with its price as text, for example "Price: $24.00" or "Price: from €12". Use the price the seller states; write "Price on request" when none is stated, and never invent a price;',
    '- category: the kind of product, such as "Mugs" or "Gift sets", reused across products;',
    '- tags: material, style or use;',
    "- source URL: the product's own page.",
].join('\n');

/** The pipeline request of a store: the member's prompt, then {@link STORE_CATALOG_BRIEF}. */
export function withStoreCatalogBrief(request: GenerationRequest): GenerationRequest {
    const prompt = request.prompt?.trim();
    return {
        ...request,
        prompt: prompt ? `${prompt}\n\n${STORE_CATALOG_BRIEF}` : STORE_CATALOG_BRIEF,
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
