import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EverHostLink } from './EverHostLink';

/**
 * A self-hosted install renders no link to an Ever host (the egress audit's
 * browser leg fails on a new one). jsdom serves this suite from a non-Ever
 * origin, like a self-hosted install; the Ever-hosted case is
 * EverHostLink.hosted.unit.spec.tsx.
 */
describe('EverHostLink on a self-hosted install', () => {
    it('renders the fallback, with no address in the page', () => {
        expect(window.location.hostname).not.toMatch(/(^|\.)ever\.works$/);
        const { container } = render(
            <p>
                Get a code at{' '}
                <EverHostLink href="https://app.ever.co" fallback="app.ever.co" testId="link">
                    app.ever.co
                </EverHostLink>
            </p>,
        );
        expect(screen.queryByTestId('link')).toBeNull();
        expect(container.textContent).toBe('Get a code at app.ever.co');
        expect(container.querySelectorAll('[href]')).toHaveLength(0);
    });

    it('renders nothing without a fallback', () => {
        const { container } = render(
            <EverHostLink href="https://docs.ever.works/ever-platform/connection">
                Docs
            </EverHostLink>,
        );
        expect(container.innerHTML).toBe('');
    });
});
