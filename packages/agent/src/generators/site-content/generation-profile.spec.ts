import { getWebsiteTemplateIdWithoutSavedDefault } from '../website-generator/config/website-template.config';
import { isSiteContentProfile, resolveGenerationProfile } from './generation-profile';

/**
 * Chip → kind → template → generation profile.
 *
 * The chip → kind step is `landingTypeToWorkKind` in `apps/web`
 * (`components/onboarding/prompt-handoff.ts`, pinned by its own spec); the
 * rows below start from the kinds it produces.
 */
describe('generation profile (the kind switch)', () => {
    it.each([
        // [chip, kind, default template, profile]
        ['blog', 'blog', 'web', 'blog'],
        ['directory-website', 'directory', 'classic', 'directory'],
        ['directory', 'directory', 'classic', 'directory'],
        ['awesome-repo', 'awesome-repo', 'classic', 'directory'],
        ['store', 'store', 'classic', 'store'],
        ['landing-page', 'landing-page', 'web', 'landing-page'],
        ['landing', 'landing', 'web', 'landing-page'],
        ['website', 'website', 'web', 'website'],
        ['knowledge-base', 'knowledge-base', 'web', 'knowledge-base'],
    ])('chip %s → kind %s → template %s → %s generation', (_chip, kind, template, profile) => {
        expect(getWebsiteTemplateIdWithoutSavedDefault(kind)).toBe(template);
        expect(resolveGenerationProfile(kind)).toBe(profile);
    });

    it.each([
        undefined,
        null,
        '',
        'default',
        'company',
        'campaign',
        'repo',
        'app',
        'project',
        'no-such-kind',
    ])('keeps the item pipeline for %p', (kind) => {
        expect(resolveGenerationProfile(kind as string | null | undefined)).toBe('directory');
    });

    it('normalizes case and whitespace like the rest of the kind vocabulary', () => {
        expect(resolveGenerationProfile('  Blog ')).toBe('blog');
    });

    it('marks only content profiles as site content', () => {
        expect(isSiteContentProfile('blog')).toBe(true);
        expect(isSiteContentProfile('landing-page')).toBe(true);
        expect(isSiteContentProfile('website')).toBe(true);
        expect(isSiteContentProfile('knowledge-base')).toBe(true);
        expect(isSiteContentProfile('directory')).toBe(false);
        expect(isSiteContentProfile('store')).toBe(false);
    });
});
