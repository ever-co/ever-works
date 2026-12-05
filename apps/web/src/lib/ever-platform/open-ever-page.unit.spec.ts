import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { everPageUrl, openEverPage } from './open-ever-page';

/**
 * The one way a licence suggestion leads to a page on an Ever host: a button
 * that opens it in a new tab. Pinned: only an `https://` address is opened,
 * the new tab gets no handle on this one, and nothing else is ever opened.
 */
const NOT_OPENED: ReadonlyArray<[string, unknown]> = [
    ['plain http', 'http://app.ever.co/o/acme/billing'],
    ['a script', 'javascript:alert(1)'],
    ['a script dressed as https', 'javascript:https://app.ever.co'],
    ['data', 'data:text/html,<p>hello</p>'],
    ['a path of this installation', '/settings/ever-platform'],
    ['a protocol-relative address', '//app.ever.co/o/acme/billing'],
    ['no slashes after the scheme', 'https:app.ever.co'],
    ['a scheme and nothing else', 'https://'],
    ['a host with a user name', 'https://app.ever.co@example.com/o/acme/billing'],
    ['a host with a user name and a password', 'https://user:secret@app.ever.co/'],
    ['leading space', ' https://app.ever.co'],
    ['another case of the scheme', 'HTTPS://app.ever.co'],
    ['an empty string', ''],
    ['nothing', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { href: 'https://app.ever.co' }],
];

describe('everPageUrl', () => {
    it('keeps an https address as it was given', () => {
        expect(everPageUrl('https://app.ever.co/o/acme/billing')).toBe(
            'https://app.ever.co/o/acme/billing',
        );
        expect(everPageUrl('https://ever.works/pricing')).toBe('https://ever.works/pricing');
        // Not rewritten: no trailing slash added, the query and the fragment kept.
        expect(everPageUrl('https://app.ever.co')).toBe('https://app.ever.co');
        expect(everPageUrl('https://app.ever.co/o/acme/billing?tab=members#add')).toBe(
            'https://app.ever.co/o/acme/billing?tab=members#add',
        );
    });

    it.each(NOT_OPENED)('answers null for %s', (_name, address) => {
        expect(everPageUrl(address)).toBeNull();
    });
});

describe('openEverPage', () => {
    let open: MockInstance<typeof window.open>;

    beforeEach(() => {
        open = vi.spyOn(window, 'open').mockImplementation(() => null);
    });
    afterEach(() => {
        open.mockRestore();
    });

    it('opens an https address in a new tab that gets no handle on this one', () => {
        expect(openEverPage('https://app.ever.co/o/acme/billing')).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(
            'https://app.ever.co/o/acme/billing',
            '_blank',
            'noopener,noreferrer',
        );
    });

    it.each(NOT_OPENED)('opens nothing for %s', (_name, address) => {
        expect(openEverPage(address)).toBe(false);
        expect(open).not.toHaveBeenCalled();
    });

    it('opens nothing where there is no window (the server render)', () => {
        vi.stubGlobal('window', undefined);
        try {
            expect(openEverPage('https://app.ever.co')).toBe(false);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(open).not.toHaveBeenCalled();
    });
});
