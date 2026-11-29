/**
 * Prompts for content-kind generation. Built as plain strings (no `{var}`
 * placeholders) so `askJson`'s template substitution leaves them untouched.
 */

export interface SitePromptContext {
    /** The member's prompt for the Work. */
    prompt: string;
    /** The Work's name, when it has one. */
    workName?: string;
    /** The Work's description, when it has one. */
    workDescription?: string;
}

const SHARED_RULES = [
    'Write in the language of the brief.',
    'Never invent facts about real people, companies, prices or statistics.',
    'In the About copy, do not invent a founding year, founders, team size, locations or customer numbers.',
    'Do not use emojis.',
];

function brief(context: SitePromptContext): string {
    const lines = [`Brief: ${context.prompt.trim()}`];
    if (context.workName?.trim())
        lines.push(`Name chosen by the owner: ${context.workName.trim()}`);
    if (context.workDescription?.trim()) {
        lines.push(`Owner's description: ${context.workDescription.trim()}`);
    }
    return lines.join('\n');
}

export function buildBlogSiteCopyPrompt(
    context: SitePromptContext,
    featureIcons: readonly string[],
): string {
    return [
        'You are the editor launching a new blog. Write the copy for its website home page.',
        brief(context),
        '',
        'Return JSON with:',
        '- name: the blog name (keep the owner\'s name when one is given), tagline, description (one or two sentences), author (the byline for posts, e.g. "The <name> team").',
        '- hero: optional short badge, title and highlight (the title is followed by the highlighted words), subtitle.',
        `- features: the topics readers will find here. eyebrow, title, subtitle and 3 to 6 items, each with icon (one of: ${featureIcons.join(', ')}), title, description.`,
        '- steps: how to get the most out of the blog (start here, follow, join in). eyebrow, title, subtitle and 3 items.',
        '- testimonials: 3 short statements of what a typical reader gets. author is a reader description such as "Weekend gardener", never a made-up full name; role is "Reader".',
        '- plans: ways to follow the blog (for example free reading and a newsletter). eyebrow, title, subtitle and 1 to 3 items with name, price ("Free" unless the brief states a price), optional period, description, features, optional highlighted.',
        '- faq: title and 3 to 6 questions a new reader would ask, with answers.',
        '- finalCta: title and subtitle inviting readers to start reading.',
        '- about: the About page of the blog. Optional short eyebrow, title, body (2 or 3 short paragraphs: why the blog exists and who it is for), values (3 items with title and description: what readers can expect from it).',
        '',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildLandingSiteCopyPrompt(
    context: SitePromptContext,
    featureIcons: readonly string[],
): string {
    return [
        'You are the copywriter of a one-page landing site. Write all of its copy.',
        brief(context),
        '',
        'Return JSON with:',
        "- name: the product or company name (keep the owner's name when one is given), tagline, description (one or two sentences).",
        '- hero: optional short badge, title and highlight (the title is followed by the highlighted words), subtitle that states the main benefit.',
        `- features: the main benefits. eyebrow, title, subtitle and 3 to 6 items, each with icon (one of: ${featureIcons.join(', ')}), title, description.`,
        '- steps: how it works, in 3 steps. eyebrow, title, subtitle and 3 items.',
        '- testimonials: 3 short statements of the value a typical customer gets. author is a customer role such as "Operations lead", never a made-up full name or company; role is the kind of customer, such as "Small agency".',
        '- plans: 1 to 3 plans with name, price, optional period, description, features, optional highlighted. Use the prices the brief states; without them, use "Free" for an entry plan and "Contact us" for the others.',
        '- faq: title and 3 to 6 questions a visitor would ask before signing up, with answers.',
        '- finalCta: title and subtitle for the closing call to action.',
        '- about: the About page. Optional short eyebrow, title, body (2 or 3 short paragraphs: the problem it solves and for whom), values (3 items with title and description: what it stands for).',
        '',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildWebsiteSiteCopyPrompt(
    context: SitePromptContext,
    featureIcons: readonly string[],
): string {
    return [
        'You are the copywriter of a business website. Write the copy for its home page.',
        brief(context),
        '',
        'Return JSON with:',
        "- name: the business name (keep the owner's name when one is given), tagline, description (one or two sentences).",
        '- hero: optional short badge, title and highlight (the title is followed by the highlighted words), subtitle that says what the business does and for whom.',
        `- features: the services or offerings. eyebrow, title, subtitle and 3 to 6 items, each with icon (one of: ${featureIcons.join(', ')}), title, description.`,
        '- steps: how working with the business goes, in 3 steps. eyebrow, title, subtitle and 3 items.',
        '- testimonials: 3 short statements of the value a typical client gets. author is a client role such as "Practice manager", never a made-up full name or company; role is the kind of client.',
        '- plans: 1 to 3 packages with name, price, optional period, description, features, optional highlighted. Use the prices the brief states; without them, use "Contact us".',
        '- faq: title and 3 to 6 questions a prospective client would ask, with answers.',
        '- finalCta: title and subtitle inviting the visitor to get in touch.',
        '- about: the About page of the business. Optional short eyebrow, title, body (2 or 3 short paragraphs: what the business does, how and for whom), values (3 items with title and description: what clients can count on).',
        '',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildWebsitePagePlanPrompt(
    context: SitePromptContext,
    count: number,
    existingTitles: readonly string[],
): string {
    const lines = [
        `You are planning the pages of a business website. Plan ${count} new pages for it, besides its home, pricing and contact pages.`,
        brief(context),
        '',
        'Return JSON { "entries": [...] } where each page has: title (short, as in a menu), description (one sentence), category (the menu section it belongs to, such as "Services" or "Company"), tags (1 to 3 short tags).',
        'Prefer the pages a visitor of this business needs: one per main service, how the business works, who it serves.',
    ];
    if (existingTitles.length > 0) {
        lines.push('', 'The site already has these pages; do not repeat them:');
        for (const title of existingTitles) lines.push(`- ${title}`);
    }
    lines.push('', ...SHARED_RULES);
    return lines.join('\n');
}

export function buildWebsitePageBodyPrompt(
    context: SitePromptContext,
    page: { title: string; description: string; category: string; tags: readonly string[] },
): string {
    return [
        'You are writing one page of a business website.',
        brief(context),
        '',
        `Page title: ${page.title}`,
        `Summary: ${page.description}`,
        `Menu section: ${page.category}`,
        '',
        'Return JSON { "markdown": "..." } with the page body in Markdown: 300 to 600 words, an opening paragraph, two to four "##" sections, and a closing line that invites the visitor to get in touch.',
        'Do not repeat the title as a heading; the page already shows it.',
        'Do not add links.',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildBlogPostPlanPrompt(
    context: SitePromptContext,
    count: number,
    existingTitles: readonly string[],
): string {
    const lines = [
        `You are the editor of a blog. Plan ${count} new posts for it.`,
        brief(context),
        '',
        'Return JSON { "entries": [...] } where each post has: title, description (one sentence for the post list), category (one broad section of the blog, reused across posts), tags (2 to 4 short tags).',
        'Each post must stand on its own and cover a different angle.',
    ];
    if (existingTitles.length > 0) {
        lines.push('', 'The blog already has these posts; do not repeat them or their angle:');
        for (const title of existingTitles) lines.push(`- ${title}`);
    }
    lines.push('', ...SHARED_RULES);
    return lines.join('\n');
}

export function buildBlogPostBodyPrompt(
    context: SitePromptContext,
    post: { title: string; description: string; category: string; tags: readonly string[] },
): string {
    return [
        'You are writing one post for a blog.',
        brief(context),
        '',
        `Post title: ${post.title}`,
        `Summary: ${post.description}`,
        `Section: ${post.category}`,
        `Tags: ${post.tags.join(', ')}`,
        '',
        'Return JSON { "markdown": "..." } with the post body in Markdown: 600 to 1000 words, an opening paragraph, two to four "##" sections, and a short closing paragraph.',
        'Do not repeat the title as a heading; the page already shows it.',
        'Do not add links unless they are to well-known public resources.',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildKnowledgeBaseSiteCopyPrompt(
    context: SitePromptContext,
    featureIcons: readonly string[],
): string {
    return [
        'You are the editor of a new knowledge base: a help centre of how-to guides and reference articles. Write the copy for its home page.',
        brief(context),
        '',
        'Return JSON with:',
        "- name: the knowledge base name (keep the owner's name when one is given), tagline, description (one or two sentences: what it covers and for whom).",
        '- hero: optional short badge, title and highlight (the title is followed by the highlighted words), subtitle that says what a reader can learn or solve here.',
        `- features: the main topics it covers. eyebrow, title, subtitle and 3 to 6 items, each with icon (one of: ${featureIcons.join(', ')}), title, description.`,
        '- steps: how to use it (find the topic, follow the guide, get help), in 3 steps. eyebrow, title, subtitle and 3 items.',
        '- faq: title and 3 to 6 questions a new reader would ask, with answers.',
        '- finalCta: title and subtitle inviting the reader to browse the articles.',
        '- about: the About page. Optional short eyebrow, title, body (2 or 3 short paragraphs: why the knowledge base exists and who it is for), values (3 items with title and description: what readers can count on, such as accuracy and plain language).',
        'Do not write testimonials or plans: a knowledge base has neither.',
        '',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildKnowledgeBaseArticlePlanPrompt(
    context: SitePromptContext,
    count: number,
    existingTitles: readonly string[],
    existingSections: readonly string[] = [],
): string {
    const lines = [
        `You are the editor of a knowledge base. Plan ${count} new articles for it.`,
        brief(context),
        '',
        'Return JSON { "entries": [...] } where each article has: title, description (one sentence: what the reader will be able to do or know after reading it), category (the section of the knowledge base it belongs to), tags (1 to 3 short tags).',
        'Mix how-to guides (one task each, with a title that names the task, such as "How to ...") and reference articles (facts to look up: options, settings, terms, limits).',
        'Use 2 to 4 sections in all, such as "Getting started", "How-to guides" and "Reference", and give every article of a section exactly the same section name.',
        'List the articles in reading order, the first one for a beginner.',
    ];
    if (existingSections.length > 0) {
        lines.push(
            '',
            'The knowledge base already has these sections; reuse them where an article fits:',
        );
        for (const section of existingSections) lines.push(`- ${section}`);
    }
    if (existingTitles.length > 0) {
        lines.push('', 'It already has these articles; do not repeat them:');
        for (const title of existingTitles) lines.push(`- ${title}`);
    }
    lines.push('', ...SHARED_RULES);
    return lines.join('\n');
}

export function buildKnowledgeBaseArticleBodyPrompt(
    context: SitePromptContext,
    article: { title: string; description: string; category: string; tags: readonly string[] },
): string {
    return [
        'You are writing one article of a knowledge base.',
        brief(context),
        '',
        `Article title: ${article.title}`,
        `Summary: ${article.description}`,
        `Section: ${article.category}`,
        '',
        'Return JSON { "markdown": "..." } with the article body in Markdown: 300 to 700 words.',
        'For a how-to guide: one sentence on when to use it, a "##" section listing what is needed first (only when something is), numbered steps, and what the reader sees when it worked.',
        'For a reference article: a short definition, then "##" sections with lists or a table of the options, settings or terms, each with a one-line explanation.',
        'Do not repeat the title as a heading; the page already shows it.',
        'Do not invent product names, version numbers, menu paths or settings the brief does not support; describe them in general terms instead.',
        'Do not add links.',
        ...SHARED_RULES,
    ].join('\n');
}
