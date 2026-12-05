/**
 * How the licence suggestions of a self-hosted installation lead to a page on
 * an Ever host (where members are added, the list of licences): a **button**
 * that opens it in a new tab. Never a link.
 *
 * The page of the installation holds no `href` to an Ever host, so opening it
 * contacts none: the browser first names the host when a person presses the
 * button (the egress audit's browser leg fails on a rendered link,
 * `tools/egress-audit/README.md`).
 *
 * The addresses come from the installation's own API
 * (`GET /api/ever-connect/licence-summary`, `links.addMembers` and
 * `links.pricing`). No host is named here.
 */

/**
 * An address of the licence summary as a browser may open it: the same string
 * when it is an absolute `https://` address, `null` for anything else (another
 * scheme such as `javascript:` or plain `http:`, a path, an address that
 * carries a user name or a password, something that is not an address at all).
 *
 * An answer of the API is not trusted as it is: with `null` nothing is opened
 * and nothing about the address is shown.
 *
 * The scheme is matched as the API writes it, in lower case. `HTTPS://` and
 * `https:` without its slashes are addresses to a browser too, and are refused
 * here on purpose: what is shown (the address without `https://`) and what is
 * opened are then always the same string.
 */
export function everPageUrl(address: unknown): string | null {
    if (typeof address !== 'string' || !address.startsWith('https://')) return null;
    try {
        const url = new URL(address);
        const plain = url.protocol === 'https:' && url.username === '' && url.password === '';
        return plain ? address : null;
    } catch {
        return null;
    }
}

/**
 * Opens `address` in a new tab, when `everPageUrl` accepts it. The new tab gets
 * no handle on this one (`noopener`) and is not told where it was opened from
 * (`noreferrer`).
 *
 * Call it from a click: a browser lets a page open a tab only then. Answers
 * whether a tab was asked for.
 */
export function openEverPage(address: unknown): boolean {
    const url = everPageUrl(address);
    if (url === null || typeof window === 'undefined') return false;
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
}
