import { mergeWorksConfigIntoDataConfig, withoutWorkKindAndSpec } from '../works-config-data';

describe('mergeWorksConfigIntoDataConfig', () => {
    it('stores works config generation state without overwriting existing import metadata', () => {
        const config = mergeWorksConfigIntoDataConfig(
            {
                metadata: {
                    initial_prompt: 'Existing prompt',
                },
            },
            'Cloud Pricing',
            {
                name: 'Cloud Pricing',
                initialPrompt: 'Build cloud pricing work',
                model: 'gpt-5.2',
                providers: {
                    ai: 'openai',
                    pipeline: 'claude-code',
                },
            },
        );

        expect(config.metadata).toMatchObject({
            initial_prompt: 'Existing prompt',
            last_request_data: {
                name: 'Cloud Pricing',
                prompt: 'Build cloud pricing work',
                model: 'gpt-5.2',
                providers: {
                    ai: 'openai',
                    pipeline: 'claude-code',
                },
                pluginConfig: {},
            },
        });
    });

    it('returns the original config when works config is not available', () => {
        const config = { metadata: { imported_from: 'source/repo' } };

        expect(mergeWorksConfigIntoDataConfig(config, 'Work', null)).toBe(config);
    });
});

describe('withoutWorkKindAndSpec', () => {
    it('drops kind and spec and keeps every other key, without changing the source config', () => {
        const source = {
            kind: 'blog',
            spec: { kind: 'blog', generation: { posts_per_run: 3 } },
            company_name: 'Acme',
            metadata: { initial_prompt: 'Write about Acme' },
            version: '0.1.4',
        };

        const copied = withoutWorkKindAndSpec(source);

        expect(copied).toEqual({
            company_name: 'Acme',
            metadata: { initial_prompt: 'Write about Acme' },
            version: '0.1.4',
        });
        expect(source).toHaveProperty('kind', 'blog');
        expect(source).toHaveProperty('spec');
    });

    it('returns a config without either key as it is', () => {
        expect(withoutWorkKindAndSpec({ company_name: 'Acme' })).toEqual({ company_name: 'Acme' });
        expect(withoutWorkKindAndSpec({})).toEqual({});
    });
});
