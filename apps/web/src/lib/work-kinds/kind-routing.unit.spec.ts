import { describe, expect, it } from 'vitest';
import {
    WORK_KIND_CAPABILITIES,
    isUserSelectableWorkKind,
    normalizeWorkKind,
} from '@ever-works/contracts';
import { readPromptHandoff } from '@/components/onboarding/prompt-handoff';
import { CHIP_TO_CANVAS_ROUTE, CHIP_TO_WORK_KIND } from '@/components/new/new-prompt.shared';
import { ROUTES } from '@/lib/constants';
import { CHIP_ORDER, WORK_KIND_ORDER } from './chip-values';

/**
 * Generation that follows the chosen chip: the web half of the per-kind
 * end-to-end tests.
 *
 * Every chip that names a kind with its own generation must reach the API as
 * exactly that kind string, from each place a member picks it: the ever.works
 * home-page chips (the onboarding hand-off), the `/new` chips (which open
 * `/works/new?kind=`) and the `/works/new` kind row. The agent half,
 * `packages/agent/src/generators/kind-generation.end-to-end.spec.ts`, takes the
 * same kind strings through the default website template, the generation and
 * the files written, and checks the output against the same capability labels
 * as below. A chip routed to another kind fails here; a kind routed to another
 * generation fails there.
 */
const GENERATED_KINDS: ReadonlyArray<{
    kind: string;
    /** The `type` values the ever.works home page sends for this chip. */
    homeChips: readonly string[];
    /** What the dashboard calls the Work's items (`WORK_KIND_CAPABILITIES`), null without items. */
    itemsLabel: string | null;
}> = [
    { kind: 'directory', homeChips: ['directory-website', 'directory'], itemsLabel: 'items' },
    { kind: 'awesome-repo', homeChips: ['awesome-repo'], itemsLabel: 'items' },
    { kind: 'store', homeChips: ['store'], itemsLabel: 'products' },
    { kind: 'blog', homeChips: ['blog'], itemsLabel: 'posts' },
    { kind: 'website', homeChips: ['website'], itemsLabel: 'pages' },
    { kind: 'landing-page', homeChips: ['landing-page', 'landing'], itemsLabel: null },
    { kind: 'knowledge-base', homeChips: ['knowledge-base'], itemsLabel: 'articles' },
];

const handoffUrl = (type: string) =>
    `https://app.ever.works/onboarding#prompt=${encodeURIComponent('A catalog of handmade mugs')}&type=${encodeURIComponent(type)}`;

describe('chip -> Work kind, for every kind with its own generation', () => {
    it.each(GENERATED_KINDS)('$kind is a canonical, selectable kind', ({ kind }) => {
        // The API stores the kind as sent: an alias or an unknown string would
        // become `default` and generate a directory.
        expect(normalizeWorkKind(kind)).toBe(kind);
        expect(isUserSelectableWorkKind(kind)).toBe(true);
    });

    it.each(GENERATED_KINDS)(
        '$kind: the home-page chip hands off that kind to quick-create',
        ({ kind, homeChips }) => {
            for (const type of homeChips) {
                expect(readPromptHandoff(handoffUrl(type))?.kind).toBe(kind);
            }
        },
    );

    it.each(GENERATED_KINDS)(
        '$kind: the /new chip opens /works/new with that kind, and /works/new offers it',
        ({ kind }) => {
            const chip = kind as (typeof CHIP_ORDER)[number];
            expect(CHIP_ORDER).toContain(chip);
            expect(CHIP_TO_WORK_KIND[chip]).toBe(kind);
            expect(CHIP_TO_CANVAS_ROUTE[chip]).toBe(ROUTES.DASHBOARD_WORKS_NEW);
            // `/works/new` reads `?kind=` against this list and drops anything else.
            expect(WORK_KIND_ORDER).toContain(kind);
        },
    );

    it.each(GENERATED_KINDS)(
        '$kind: the dashboard labels its items as the generation writes them',
        ({ kind, itemsLabel }) => {
            const { items } = WORK_KIND_CAPABILITIES[normalizeWorkKind(kind)];
            expect(items.enabled ? items.labelKey : null).toBe(itemsLabel);
        },
    );

    it('every kind a /new chip sends is one /works/new accepts', () => {
        for (const kind of Object.values(CHIP_TO_WORK_KIND)) {
            expect(WORK_KIND_ORDER).toContain(kind);
        }
    });

    it('chips without a generated kind of their own leave the kind to the platform', () => {
        for (const type of ['mission', 'idea', 'company', 'agent', 'task', 'repo', 'app']) {
            const handoff = readPromptHandoff(handoffUrl(type));
            // The prompt is still handed off; only the kind is left out.
            expect(handoff).not.toBeNull();
            expect(handoff?.kind).toBeUndefined();
        }
    });
});
