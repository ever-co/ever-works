/**
 * Prompts for content-kind generation. Built as plain strings (no `{var}`
 * placeholders) so `askJson`'s template substitution leaves them untouched.
 */

export interface BlogPromptContext {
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
    'Do not use emojis.',
];

function brief(context: BlogPromptContext): string {
    const lines = [`Brief: ${context.prompt.trim()}`];
    if (context.workName?.trim())
        lines.push(`Blog name chosen by the owner: ${context.workName.trim()}`);
    if (context.workDescription?.trim()) {
        lines.push(`Owner's description: ${context.workDescription.trim()}`);
    }
    return lines.join('\n');
}

export function buildBlogSiteCopyPrompt(
    context: BlogPromptContext,
    featureIcons: readonly string[],
): string {
    return [
        'You are the editor launching a new blog. Write the copy for its website home page.',
        brief(context),
        '',
        'Return JSON with:',
        '- name: the blog name (keep the owner\'s name when one is given), tagline, description (one or two sentences), author (the byline for posts, e.g. "The <name> team").',
        '- hero: optional short badge, title and highlight (the title is followed by the highlighted words), subtitle.',
        `- topics: what readers will find here. eyebrow, title, subtitle and 3 to 6 items, each with icon (one of: ${featureIcons.join(', ')}), title, description.`,
        '- steps: how to get the most out of the blog (start here, follow, join in). eyebrow, title, subtitle and 3 items.',
        '- testimonials: 3 short statements of what a typical reader gets. author is a reader description such as "Weekend gardener", never a made-up full name; role is "Reader".',
        '- plans: ways to follow the blog (for example free reading and a newsletter). eyebrow, title, subtitle and 1 to 3 items with name, price ("Free" unless the brief states a price), optional period, description, features, optional highlighted.',
        '- faq: title and 3 to 6 questions a new reader would ask, with answers.',
        '- finalCta: title and subtitle inviting readers to start reading.',
        '',
        ...SHARED_RULES,
    ].join('\n');
}

export function buildBlogPostPlanPrompt(
    context: BlogPromptContext,
    count: number,
    existingTitles: readonly string[],
): string {
    const lines = [
        `You are the editor of a blog. Plan ${count} new posts for it.`,
        brief(context),
        '',
        'Return JSON { "posts": [...] } where each post has: title, description (one sentence for the post list), category (one broad section of the blog, reused across posts), tags (2 to 4 short tags).',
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
    context: BlogPromptContext,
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
