import { USER_SELECTABLE_WORK_KINDS, WORK_KINDS } from '@ever-works/contracts';
import { IMPORTABLE_WORK_KINDS, resolveImportedWorkKind } from '../imported-work-kind';

/** The selectable kinds an import must never create (each has a create path of its own). */
const SELECTABLE_BUT_NOT_IMPORTABLE = ['repo', 'app'];

describe('resolveImportedWorkKind', () => {
    it.each(IMPORTABLE_WORK_KINDS.map((kind) => [kind]))('keeps the generated kind %s', (kind) => {
        expect(resolveImportedWorkKind(kind)).toBe(kind);
    });

    it('normalizes casing, whitespace and the landing alias like every kind reader', () => {
        expect(resolveImportedWorkKind(' Blog ')).toBe('blog');
        expect(resolveImportedWorkKind('KNOWLEDGE-BASE')).toBe('knowledge-base');
        expect(resolveImportedWorkKind('landing')).toBe('landing-page');
    });

    it.each([['repo'], ['app'], ['company'], ['campaign'], ['project'], ['default']])(
        'keeps the column default for %s, a kind an import may not create',
        (kind) => {
            expect(resolveImportedWorkKind(kind)).toBeUndefined();
        },
    );

    it.each([['storefront'], [''], ['   '], ['__proto__'], ['constructor']])(
        'keeps the column default for the unknown kind %j',
        (kind) => {
            expect(resolveImportedWorkKind(kind)).toBeUndefined();
        },
    );

    it.each([[undefined], [null], [42], [true], [{ kind: 'blog' }], [['blog']]])(
        'keeps the column default for the non-string %j',
        (value) => {
            expect(resolveImportedWorkKind(value)).toBeUndefined();
        },
    );

    it('decides every user-selectable kind: importable, or one of the kinds with a create path of its own', () => {
        const importable = new Set<string>(IMPORTABLE_WORK_KINDS);
        for (const kind of USER_SELECTABLE_WORK_KINDS) {
            expect(importable.has(kind) || SELECTABLE_BUT_NOT_IMPORTABLE.includes(kind)).toBe(true);
        }
        for (const kind of IMPORTABLE_WORK_KINDS) {
            expect(USER_SELECTABLE_WORK_KINDS as readonly string[]).toContain(kind);
            expect(WORK_KINDS as readonly string[]).toContain(kind);
        }
        expect(
            IMPORTABLE_WORK_KINDS.filter((kind) => SELECTABLE_BUT_NOT_IMPORTABLE.includes(kind)),
        ).toEqual([]);
    });
});
