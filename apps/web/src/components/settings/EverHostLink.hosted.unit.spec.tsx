/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "https://app.ever.works/en/settings/ever-platform" }
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EverHostLink } from './EverHostLink';

/**
 * Ever's own hosted app keeps the links to Ever hosts of Settings → Ever
 * Platform; a self-hosted install does not (EverHostLink.unit.spec.tsx).
 */
describe("EverHostLink on Ever's hosted app", () => {
    it('is a link that opens in a new tab', async () => {
        expect(window.location.hostname).toBe('app.ever.works');
        render(
            <EverHostLink href="https://app.ever.co" fallback="app.ever.co" testId="link">
                app.ever.co
            </EverHostLink>,
        );
        const link = await screen.findByTestId('link');
        expect(link).toHaveAttribute('href', 'https://app.ever.co');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        expect(link).toHaveTextContent('app.ever.co');
    });
});
