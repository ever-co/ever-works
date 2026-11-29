import type { EntryPlan, SiteCopy } from '../site-content.schemas';

/** What a model might answer for a blog's site copy, with the usual imperfections. */
export function blogSiteCopy(overrides: Partial<SiteCopy> = {}): SiteCopy {
    return {
        name: 'Rooted',
        tagline: 'Small-space gardening, one season at a time.',
        description: 'Practical notes on growing food on balconies, patios and windowsills.',
        author: 'The Rooted team',
        hero: {
            badge: 'New posts weekly',
            title: 'Grow more in',
            highlight: 'less space',
            subtitle: 'Tested advice for balcony and container gardeners.',
        },
        features: {
            eyebrow: 'Topics',
            title: 'What you will find here',
            subtitle: 'The questions small-space growers ask most.',
            items: [
                { icon: 'Sparkles', title: 'Containers', description: 'Pots, soil and drainage.' },
                { icon: 'leaf', title: 'Herbs', description: 'Herbs that thrive indoors.' },
                { icon: 'Zap', title: 'Fast crops', description: 'Harvests in weeks.' },
                { icon: 'zap', title: 'containers', description: 'A duplicate topic.' },
            ],
        },
        steps: {
            eyebrow: 'Start here',
            title: 'How to use this blog',
            subtitle: 'Three steps.',
            items: [
                { title: 'Read the basics', description: 'Start with containers.' },
                { title: 'Pick a crop', description: 'Choose one to grow.' },
                { title: 'Share results', description: 'Tell us how it went.' },
            ],
        },
        testimonials: {
            eyebrow: 'Readers',
            title: 'What readers get',
            items: [
                {
                    quote: 'My first basil that survived.',
                    author: 'Balcony grower',
                    role: 'Reader',
                },
            ],
        },
        plans: {
            eyebrow: 'Follow',
            title: 'Ways to follow',
            subtitle: 'Free to read.',
            items: [
                {
                    name: 'Reader',
                    price: 'Free',
                    description: 'Every post.',
                    features: ['All posts'],
                },
                {
                    name: 'Newsletter',
                    price: '$3',
                    period: '/mo',
                    description: 'A monthly digest.',
                    features: ['Digest', 'Digest'],
                    highlighted: true,
                },
            ],
        },
        faq: {
            title: 'Questions',
            items: [{ question: 'How often do you post?', answer: 'Weekly.' }],
        },
        finalCta: { title: 'Start growing', subtitle: 'Read the latest posts.' },
        about: {
            eyebrow: 'Why Rooted',
            title: 'Gardening for people without gardens',
            body: ['Most advice assumes a backyard.', '  ', 'This blog starts from a balcony.'],
            values: [
                { title: 'Tested', description: 'Every tip was tried in a pot first.' },
                { title: 'tested', description: 'A duplicate card.' },
                { title: 'Plain', description: 'No jargon.' },
            ],
        },
        ...overrides,
    };
}

export function blogPostPlan(titles: string[]): EntryPlan {
    return {
        entries: titles.map((title, index) => ({
            title,
            description: `About ${title}.`,
            category: index % 2 === 0 ? 'Containers' : 'Herbs',
            tags: ['Balcony', 'Beginners'],
        })),
    };
}
