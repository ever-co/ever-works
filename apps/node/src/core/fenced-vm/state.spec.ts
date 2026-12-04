import { describe, expect, it } from 'vitest';
import { guardedVmStateStore, type VmState, type VmStateStore } from './state';

describe('guardedVmStateStore (FL-21, Windows root ownership)', () => {
	function inner(seen: string[]): VmStateStore {
		return {
			root: 'C:\\ProgramData\\EverWorks\\VMs',
			dirFor: (n) => `C:\\ProgramData\\EverWorks\\VMs\\${n}`,
			list: async () => {
				seen.push('list');
				return [];
			},
			get: async () => {
				seen.push('get');
				return null;
			},
			put: async () => {
				seen.push('put');
			}
		};
	}

	it('runs the guard once, before the first read or write', async () => {
		const seen: string[] = [];
		const store = guardedVmStateStore(inner(seen), async () => {
			seen.push('guard');
		});
		expect(store.dirFor('a')).toBe('C:\\ProgramData\\EverWorks\\VMs\\a');
		expect(seen).toEqual([]);
		await store.get('a');
		await store.list();
		await store.put({ name: 'a' } as VmState);
		expect(seen).toEqual(['guard', 'get', 'list', 'put']);
	});

	it('reads nothing when the guard fails', async () => {
		const seen: string[] = [];
		const store = guardedVmStateStore(inner(seen), async () => {
			throw new Error('not ours');
		});
		await expect(store.list()).rejects.toThrow('not ours');
		await expect(store.get('a')).rejects.toThrow('not ours');
		expect(seen).toEqual([]);
	});
});
