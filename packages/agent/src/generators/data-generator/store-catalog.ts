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
 * prompt handed to the pipeline starts with {@link STORE_CATALOG_BRIEF},
 * followed by the member's prompt. First, because some steps read only the
 * start of a long prompt (item generation keeps 2000 characters). The
 * stored request data (`last_request_data`, `initial_prompt`) keeps the
 * member's own prompt.
 *
 * Prices: the `classic` template renders no price field for an item, so the
 * price is written as text at the end of the description, where every card
 * and detail page shows it. Payments are out of scope (no checkout).
 */
export const STORE_CATALOG_BRIEF =
    'Product catalog of an online store. Every item is one product a customer can buy (not a company, a website, ' +
    "an article or a tool), named as its seller names it, with the product's own page as its source URL. End " +
    'each description with the product\'s price as text, as the seller states it (for example "Price: $24.00"), ' +
    'or "Price on request" when none is stated; never invent a price. Categories are kinds of product; tags are ' +
    'material, style or use.';

/** The pipeline request of a store: {@link STORE_CATALOG_BRIEF}, then the member's prompt. */
export function withStoreCatalogBrief(request: GenerationRequest): GenerationRequest {
    const prompt = request.prompt?.trim();
    return {
        ...request,
        prompt: prompt ? `${STORE_CATALOG_BRIEF}\n\n${prompt}` : STORE_CATALOG_BRIEF,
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
