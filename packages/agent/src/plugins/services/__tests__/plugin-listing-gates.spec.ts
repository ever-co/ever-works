import {
    mayEnablePlugin,
    setPluginEnableGate,
    setPluginListingGate,
    withheldPluginIds,
} from '../plugin-listing-gates';

/**
 * Plugins listed only while a condition holds. Ever AI is withheld by default
 * (a process with no connection to Ever Platform never lists it) until the
 * API's Ever AI service sets its gate.
 */
describe('plugin listing gates', () => {
    afterEach(() => {
        setPluginListingGate('ever-ai', null);
        setPluginListingGate('some-plugin', null);
    });

    it('Ever AI is withheld until a gate says otherwise', async () => {
        expect((await withheldPluginIds()).has('ever-ai')).toBe(true);
        setPluginListingGate('ever-ai', () => true);
        expect((await withheldPluginIds()).has('ever-ai')).toBe(false);
    });

    it('removing the gate brings back the default: withheld again', async () => {
        setPluginListingGate('ever-ai', () => true);
        setPluginListingGate('ever-ai', null);
        expect((await withheldPluginIds()).has('ever-ai')).toBe(true);
    });

    it('any other plugin is listed unless its gate answers false', async () => {
        expect((await withheldPluginIds()).has('some-plugin')).toBe(false);
        setPluginListingGate('some-plugin', async () => false);
        expect((await withheldPluginIds()).has('some-plugin')).toBe(true);
        setPluginListingGate('some-plugin', null);
        expect((await withheldPluginIds()).has('some-plugin')).toBe(false);
    });

    it('a gate that fails, or answers anything but true, withholds its plugin', async () => {
        setPluginListingGate('ever-ai', () => {
            throw new Error('database is down');
        });
        expect((await withheldPluginIds()).has('ever-ai')).toBe(true);
        setPluginListingGate('ever-ai', async () => Promise.reject(new Error('timeout')));
        expect((await withheldPluginIds()).has('ever-ai')).toBe(true);
        setPluginListingGate('ever-ai', () => 'yes' as unknown as boolean);
        expect((await withheldPluginIds()).has('ever-ai')).toBe(true);
    });
});

/**
 * Plugins only some users may enable. Ever AI is enabled only by an admin of
 * the installation: until the API's Ever AI service sets its gate, nobody may.
 */
describe('plugin enable gates', () => {
    afterEach(() => {
        setPluginEnableGate('ever-ai', null);
        setPluginEnableGate('some-plugin', null);
    });

    it('nobody may enable Ever AI until a gate says who', async () => {
        expect(await mayEnablePlugin('ever-ai', 'admin-1')).toBe(false);
        setPluginEnableGate('ever-ai', (userId) => userId === 'admin-1');
        expect(await mayEnablePlugin('ever-ai', 'admin-1')).toBe(true);
        expect(await mayEnablePlugin('ever-ai', 'member-1')).toBe(false);
        setPluginEnableGate('ever-ai', null);
        expect(await mayEnablePlugin('ever-ai', 'admin-1')).toBe(false);
    });

    it('any other plugin may be enabled by anyone unless its gate says no', async () => {
        expect(await mayEnablePlugin('some-plugin', 'member-1')).toBe(true);
        setPluginEnableGate('some-plugin', async () => false);
        expect(await mayEnablePlugin('some-plugin', 'member-1')).toBe(false);
    });

    it('a gate that fails, or answers anything but true, refuses', async () => {
        setPluginEnableGate('ever-ai', () => {
            throw new Error('database is down');
        });
        expect(await mayEnablePlugin('ever-ai', 'admin-1')).toBe(false);
        setPluginEnableGate('ever-ai', () => 'yes' as unknown as boolean);
        expect(await mayEnablePlugin('ever-ai', 'admin-1')).toBe(false);
    });
});
