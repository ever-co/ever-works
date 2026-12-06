// Only the disposable Pinler test process loads this supplier transport.
const assert = require('node:assert/strict');
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (target, options) => {
    const url = new URL(target instanceof Request ? target.url : target);
    if (url.hostname === '127.0.0.1') return nativeFetch(target, options);
    assert.equal(url.origin, 'https://www.searchapi.io');
    assert.equal(url.pathname, '/api/v1/search');
    assert.equal(url.searchParams.get('engine'), 'google_autocomplete');
    assert.equal(url.searchParams.get('q'), 'search measurement');
    return Response.json({
        search_metadata: { status: 'Success', id: 'offline-discovery' },
        suggestions: [{ value: 'search measurement guide' }],
    });
};
