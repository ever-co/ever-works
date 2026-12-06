import {
    DEMO_EVER_ID_DEFAULT_DOOR_URL,
    DEMO_EVER_ID_SCOPE,
    DemoEverIdConfigError,
    isDemoEverIdEnabled,
    readDemoEverIdSettings,
} from '../ever-id/demo-ever-id.config';

/**
 * The demo Ever ID sign-in's switch and settings: off unless the switch says exactly `true`, and
 * a broken setup refused at boot, naming the variable and never its value.
 */
describe('demo Ever ID settings', () => {
    const GOOD = {
        DEMO_EVER_ID_ISSUER: 'https://auth-stage.ever.co',
        DEMO_EVER_ID_CLIENT_ID: '402700000000000001',
        DEMO_EVER_ID_CLIENT_SECRET: 'a-secret-value',
        DEMO_EVER_ID_ORG_ID: '402521926712427906',
    };
    const WEB = 'https://demo.ever.works';

    describe('the switch', () => {
        it('is off when unset, empty or anything but true', () => {
            expect(isDemoEverIdEnabled({})).toBe(false);
            for (const value of ['', 'false', '1', 'yes', 'on', 'truthy', 'tru']) {
                expect([value, isDemoEverIdEnabled({ DEMO_EVER_ID_ENABLED: value })]).toEqual([
                    value,
                    false,
                ]);
            }
        });

        it('is on for true, in any case, trimmed', () => {
            for (const value of ['true', 'TRUE', ' True ']) {
                expect(isDemoEverIdEnabled({ DEMO_EVER_ID_ENABLED: value })).toBe(true);
            }
        });

        it('is off in the environment the tests run in', () => {
            expect(isDemoEverIdEnabled()).toBe(false);
        });
    });

    describe('the settings', () => {
        it('reads a complete setup, with the door by default and the web callback', () => {
            expect(readDemoEverIdSettings(GOOD, WEB)).toEqual({
                issuer: 'https://auth-stage.ever.co',
                clientId: '402700000000000001',
                clientSecret: 'a-secret-value',
                demoOrgId: '402521926712427906',
                doorUrl: DEMO_EVER_ID_DEFAULT_DOOR_URL,
                redirectUri: 'https://demo.ever.works/api/auth/ever-id/callback',
            });
            expect(DEMO_EVER_ID_DEFAULT_DOOR_URL).toBe('https://demo.ever.co/auth/demo/login');
        });

        it('drops a trailing slash of the web origin from the callback', () => {
            expect(readDemoEverIdSettings(GOOD, `${WEB}/`).redirectUri).toBe(
                'https://demo.ever.works/api/auth/ever-id/callback',
            );
        });

        it('takes another door when it is an https door path', () => {
            const settings = readDemoEverIdSettings(
                { ...GOOD, DEMO_EVER_ID_DOOR_URL: 'https://demo-stage.ever.co/auth/demo/login' },
                WEB,
            );
            expect(settings.doorUrl).toBe('https://demo-stage.ever.co/auth/demo/login');
        });

        it.each([
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: undefined }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'http://auth-stage.ever.co' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth-stage.ever.co/' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth-stage.ever.co?x=1' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'auth-stage.ever.co' }],
            // Production Ever ID: real people, never a demo's.
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth.ever.co' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://AUTH.ever.co' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth.ever.co:443' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth.ever.co:8443' }],
            ['DEMO_EVER_ID_ISSUER', { DEMO_EVER_ID_ISSUER: 'https://auth.ever.co.' }],
            ['DEMO_EVER_ID_CLIENT_ID', { DEMO_EVER_ID_CLIENT_ID: '' }],
            ['DEMO_EVER_ID_CLIENT_ID', { DEMO_EVER_ID_CLIENT_ID: 'has space' }],
            ['DEMO_EVER_ID_CLIENT_SECRET', { DEMO_EVER_ID_CLIENT_SECRET: '   ' }],
            ['DEMO_EVER_ID_ORG_ID', { DEMO_EVER_ID_ORG_ID: undefined }],
            ['DEMO_EVER_ID_ORG_ID', { DEMO_EVER_ID_ORG_ID: 'ever demo' }],
            [
                'DEMO_EVER_ID_DOOR_URL',
                { DEMO_EVER_ID_DOOR_URL: 'http://demo.ever.co/auth/demo/login' },
            ],
            ['DEMO_EVER_ID_DOOR_URL', { DEMO_EVER_ID_DOOR_URL: 'https://demo.ever.co/auth/demo' }],
            [
                'DEMO_EVER_ID_DOOR_URL',
                { DEMO_EVER_ID_DOOR_URL: 'https://demo.ever.co/auth/demo/login?x=1' },
            ],
            [
                'DEMO_EVER_ID_DOOR_URL',
                { DEMO_EVER_ID_DOOR_URL: 'https://auth-stage.ever.co/oauth/v2/authorize' },
            ],
        ])('refuses a bad %s, naming it', (variable, change) => {
            const env = { ...GOOD, ...change };
            expect(() => readDemoEverIdSettings(env, WEB)).toThrow(DemoEverIdConfigError);
            expect(() => readDemoEverIdSettings(env, WEB)).toThrow(variable);
        });

        it('refuses a web origin that is not https', () => {
            expect(() => readDemoEverIdSettings(GOOD, 'http://demo.ever.works')).toThrow('WEB_URL');
        });

        it('never puts the secret in its error', () => {
            const secret = 'secret-that-must-not-show';
            try {
                readDemoEverIdSettings(
                    { ...GOOD, DEMO_EVER_ID_CLIENT_SECRET: secret, DEMO_EVER_ID_ORG_ID: '' },
                    WEB,
                );
                throw new Error('expected a refusal');
            } catch (error) {
                expect(String((error as Error).message)).not.toContain(secret);
            }
        });
    });

    it('asks for exactly the scopes the door allows, and never offline_access', () => {
        expect(DEMO_EVER_ID_SCOPE).toBe('openid profile email urn:zitadel:iam:user:resourceowner');
        expect(DEMO_EVER_ID_SCOPE).not.toContain('offline_access');
    });
});
