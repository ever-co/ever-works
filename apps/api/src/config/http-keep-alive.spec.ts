import {
    DEFAULT_HEADERS_TIMEOUT_MS,
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    MAX_HTTP_TIMEOUT_MS,
    applyHttpKeepAliveTimeouts,
    resolveHttpKeepAliveTimeouts,
} from './http-keep-alive';

describe('resolveHttpKeepAliveTimeouts', () => {
    const run = (env: Record<string, string | undefined>) => {
        const warn = jest.fn();
        return { result: resolveHttpKeepAliveTimeouts(env, warn), warn };
    };

    it('defaults stay above the ingress 60 s upstream keep-alive, headers above keep-alive', () => {
        const { result, warn } = run({});
        expect(result).toEqual({ keepAliveTimeout: 65_000, headersTimeout: 66_000 });
        expect(DEFAULT_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(60_000);
        expect(DEFAULT_HEADERS_TIMEOUT_MS).toBeGreaterThan(DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
        expect(warn).not.toHaveBeenCalled();
    });

    it('honours both overrides', () => {
        const { result, warn } = run({
            HTTP_KEEP_ALIVE_TIMEOUT_MS: '120000',
            HTTP_HEADERS_TIMEOUT_MS: '121000',
        });
        expect(result).toEqual({ keepAliveTimeout: 120_000, headersTimeout: 121_000 });
        expect(warn).not.toHaveBeenCalled();
    });

    it('treats blank values as unset without warning', () => {
        const { result, warn } = run({
            HTTP_KEEP_ALIVE_TIMEOUT_MS: '  ',
            HTTP_HEADERS_TIMEOUT_MS: '',
        });
        expect(result.keepAliveTimeout).toBe(65_000);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each(['abc', '0', '-5', '1.5', '10s', String(MAX_HTTP_TIMEOUT_MS + 1)])(
        'ignores invalid keep-alive %j with a warning',
        (bad) => {
            const { result, warn } = run({ HTTP_KEEP_ALIVE_TIMEOUT_MS: bad });
            expect(result).toEqual({ keepAliveTimeout: 65_000, headersTimeout: 66_000 });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain('HTTP_KEEP_ALIVE_TIMEOUT_MS');
        },
    );

    it('ignores an invalid headers timeout with a warning', () => {
        const { result, warn } = run({ HTTP_HEADERS_TIMEOUT_MS: 'nope' });
        expect(result.headersTimeout).toBe(66_000);
        expect(warn.mock.calls[0][0]).toContain('HTTP_HEADERS_TIMEOUT_MS');
    });

    it('keeps headers > keep-alive when a keep-alive override alone raises it', () => {
        const { result, warn } = run({ HTTP_KEEP_ALIVE_TIMEOUT_MS: '90000' });
        expect(result).toEqual({ keepAliveTimeout: 90_000, headersTimeout: 91_000 });
        expect(warn).not.toHaveBeenCalled();
    });

    it('corrects a headers override that is not above keep-alive, with a warning', () => {
        const { result, warn } = run({
            HTTP_KEEP_ALIVE_TIMEOUT_MS: '70000',
            HTTP_HEADERS_TIMEOUT_MS: '70000',
        });
        expect(result).toEqual({ keepAliveTimeout: 70_000, headersTimeout: 71_000 });
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe('applyHttpKeepAliveTimeouts', () => {
    it('sets both properties on the server', () => {
        const server = { keepAliveTimeout: 5000, headersTimeout: 60_000 };
        const set = applyHttpKeepAliveTimeouts(server, {}, jest.fn());
        expect(server).toEqual({ keepAliveTimeout: 65_000, headersTimeout: 66_000 });
        expect(set).toEqual(server);
    });
});
