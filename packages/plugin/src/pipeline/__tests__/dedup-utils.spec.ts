import { describe, it, expect } from 'vitest';
import type { MutableItemData } from '../../common/index.js';
import {
	deduplicateByField,
	normalizeUrl,
	normalizeItemName,
	createItemLookupIndex,
	isItemDuplicate,
	filterNewItemsManually,
	isTrackingQueryParam
} from '../dedup-utils.js';
import { normalizeReferenceUrl } from '../references.js';

/**
 * CPU time this thread spent in `run(attempt)`, in ms: the best of up to three runs, stopping at
 * the first one under `ceilingMs`. Not wall clock: in `ci.yml`'s `lint-and-test` turbo runs every
 * package's tests at once in one pod, and a descheduled test counts that wait on the wall clock
 * (round 27: 1,177 ms against 1,000 for about 20 ms of work) but mostly not in its own CPU time.
 * A backtracking blowup is CPU on every run. A retry absorbs a collection that landed in one run;
 * it gets its own `attempt` so a cache in front of the code could not make it read cheap, and a
 * reading over four times the ceiling is a blowup, not a stall, so it is not retried.
 */
function cpuMs(run: (attempt: number) => unknown, ceilingMs: number): number {
	let best = Number.POSITIVE_INFINITY;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const before = process.threadCpuUsage();
		run(attempt);
		const used = process.threadCpuUsage(before);
		best = Math.min(best, (used.user + used.system) / 1000);
		if (best < ceilingMs || best >= 4 * ceilingMs) break;
	}
	return best;
}

describe('isTrackingQueryParam', () => {
	it('matches the tracking names and the utm_ prefix, in any case', () => {
		for (const key of ['utm_source', 'UTM_Medium', 'utm_', 'fbclid', 'GCLID', 'msclkid', 'srsltid']) {
			expect(isTrackingQueryParam(key)).toBe(true);
		}
	});

	it('leaves page parameters and look-alikes alone', () => {
		for (const key of ['id', 'ref', 'q', 'utmost', 'utm', 'xfbclid', 'gclid_x', '']) {
			expect(isTrackingQueryParam(key)).toBe(false);
		}
	});

	it('is the one list both URL normalizers drop', () => {
		// normalizeUrl (item dedup) and normalizeReferenceUrl (reference TTL) shape URLs
		// differently on purpose, but they must drop the same parameters.
		const tagged = 'https://example.com/tool?utm_source=a&fbclid=b&gclid=c&msclkid=d&srsltid=e&id=7';
		expect(normalizeUrl(tagged)).toBe(normalizeUrl('https://example.com/tool?id=7'));
		expect(normalizeReferenceUrl(tagged)).toBe(normalizeReferenceUrl('https://example.com/tool?id=7'));
	});
});

const item = (overrides: Partial<MutableItemData> = {}): MutableItemData =>
	({
		name: 'Test Item',
		slug: 'test-item',
		description: 'A test item',
		source_url: 'https://example.com',
		category: 'tools',
		tags: [],
		...overrides
	}) as MutableItemData;

describe('deduplicateByField', () => {
	it('removes duplicates by slug', () => {
		const items = [item({ slug: 'a' }), item({ slug: 'b' }), item({ slug: 'a', name: 'Dupe' })];
		const result = deduplicateByField(items, 'slug');
		expect(result).toHaveLength(2);
	});

	it('returns empty for empty input', () => {
		expect(deduplicateByField([], 'slug')).toEqual([]);
	});

	it('keeps items with null/undefined field values', () => {
		const items = [item({ slug: undefined }), item({ slug: undefined })];
		const result = deduplicateByField(items, 'slug');
		expect(result).toHaveLength(2);
	});

	it('skips dedup if no items have the field', () => {
		const items = [{ name: 'A' }, { name: 'B' }] as any[];
		const result = deduplicateByField(items, 'slug');
		expect(result).toHaveLength(2);
	});

	it('last-write wins for same field value', () => {
		const items = [item({ slug: 'a', name: 'First' }), item({ slug: 'a', name: 'Second' })];
		const result = deduplicateByField(items, 'slug');
		expect(result).toHaveLength(1);
		expect(result[0].name).toBe('Second');
	});
});

describe('normalizeUrl', () => {
	it('strips protocol', () => {
		expect(normalizeUrl('https://example.com')).toBe('example.com');
		expect(normalizeUrl('http://example.com')).toBe('example.com');
	});

	it('strips www prefix', () => {
		expect(normalizeUrl('https://www.example.com')).toBe('example.com');
	});

	it('strips trailing slashes', () => {
		expect(normalizeUrl('https://example.com/')).toBe('example.com');
		expect(normalizeUrl('https://example.com///')).toBe('example.com');
	});

	it('strips git tree/blob paths', () => {
		expect(normalizeUrl('https://github.com/user/repo/tree/main/src')).toBe('github.com/user/repo');
		expect(normalizeUrl('https://github.com/user/repo/blob/main/README.md')).toBe('github.com/user/repo');
	});

	it('strips hash fragments', () => {
		expect(normalizeUrl('https://example.com/page#section')).toBe('example.com/page');
	});

	it('strips trailing index files', () => {
		expect(normalizeUrl('https://example.com/index.html')).toBe('example.com');
	});

	it('returns empty for empty input', () => {
		expect(normalizeUrl('')).toBe('');
	});

	it('normalizes www + protocol combo', () => {
		expect(normalizeUrl('https://www.example.com/')).toBe('example.com');
	});

	it('strips the fragment from its first #, and a tree path that holds one', () => {
		expect(normalizeUrl('https://example.com/a#b#c')).toBe('example.com/a');
		expect(normalizeUrl('https://github.com/u/r/tree/main#readme')).toBe('github.com/u/r');
	});

	it('drops tracking query parameters so a tagged link equals the plain one', () => {
		expect(normalizeUrl('https://example.com/tool?utm_source=news&utm_medium=email')).toBe('example.com/tool');
		expect(normalizeUrl('https://example.com/?utm_campaign=x')).toBe('example.com');
		expect(normalizeUrl('https://example.com/tool/?fbclid=abc#top')).toBe('example.com/tool');
		expect(normalizeUrl('https://example.com/tool?UTM_Source=x&gclid=1&msclkid=2&srsltid=3')).toBe(
			'example.com/tool'
		);
	});

	it('keeps parameters that identify the page, in a stable order', () => {
		expect(normalizeUrl('https://example.com/item?id=7&utm_source=x')).toBe('example.com/item?id=7');
		expect(normalizeUrl('https://example.com/item?id=7')).not.toBe(normalizeUrl('https://example.com/item?id=8'));
		expect(normalizeUrl('https://example.com/s?b=1&a=2')).toBe(normalizeUrl('https://example.com/s?a=2&b=1'));
		expect(normalizeUrl('https://example.com/s?&&a=2&')).toBe('example.com/s?a=2');
	});

	it('does not treat look-alike names as tracking', () => {
		expect(normalizeUrl('https://example.com/p?utmost=1')).toBe('example.com/p?utmost=1');
		expect(normalizeUrl('https://example.com/p?ref=home')).toBe('example.com/p?ref=home');
	});

	it('drops the query with a repo branch path', () => {
		expect(normalizeUrl('https://github.com/u/r/tree/main?tab=readme')).toBe('github.com/u/r');
	});

	it('treats a tagged URL as a duplicate of the stored one', () => {
		const index = createItemLookupIndex([
			item({ name: 'Tool', slug: 'tool', source_url: 'https://example.com/tool' })
		]);
		const tagged = item({
			name: 'Other',
			slug: 'other',
			source_url: 'https://www.example.com/tool/?utm_source=x'
		});
		expect(isItemDuplicate(tagged, index)).toBe(true);
	});

	it('sorts repeated keys too, and keeps each occurrence', () => {
		expect(normalizeUrl('https://example.com/s?id=8&id=7')).toBe('example.com/s?id=7&id=8');
		expect(normalizeUrl('https://example.com/s?id=7&id=8')).toBe(normalizeUrl('https://example.com/s?id=8&id=7'));
		// A repeated pair is not collapsed: `?id=7&id=7` is left as the page sent it.
		expect(normalizeUrl('https://example.com/s?id=7&id=7')).toBe('example.com/s?id=7&id=7');
	});

	it('strips an index file in front of a kept query', () => {
		expect(normalizeUrl('https://example.com/docs/index.html?id=7')).toBe('example.com/docs?id=7');
		expect(normalizeUrl('https://example.com/docs/index.html?id=7')).toBe(
			normalizeUrl('https://example.com/docs/?id=7')
		);
		expect(normalizeUrl('https://example.com/docs/index.html?utm_source=x')).toBe('example.com/docs');
	});

	it.each([
		// The query: one split, one filter, one sort (#3270).
		['an empty query of 100,000 separators', `x?${'&'.repeat(100_000)}`],
		['50,000 distinct kept keys', `x?${Array.from({ length: 50_000 }, (_, i) => `k${i}=v`).join('&')}`],
		// CodeQL js/polynomial-redos: each old pattern's worst case. `/#.*$/` was retried from
		// every `#` before the newline.
		['100,000 fragment marks before a newline', `${'#'.repeat(100_000)}\nx`],
		// The slash stops `[^/]+` while `.` stops at the newline: the old tree/blob pattern's worst case.
		['a 100,000-character branch ref before a newline', `/tree/${'.'.repeat(100_000)}/\nx`],
		['20,000 repeated branch segments', '/tree/a'.repeat(20_000)],
		// `/\/+$/` (before the lookbehind) was retried from every slash of a run that ends short of the end.
		['100,000 slashes before a last character', `${'/'.repeat(100_000)}x`]
	])('stays linear on hostile input: %s', (_name, url) => {
		// Linear work costs well under 50 ms of CPU on each input. The old patterns take seconds
		// on their inputs (about 1 s at 50,000 characters, 4x that at 100,000), and a quadratic
		// sort of the kept keys about 1 s. A leading digit on a retry changes none of that.
		const ceilingMs = 500;
		expect(cpuMs((attempt) => normalizeUrl(attempt === 0 ? url : `${attempt}${url}`), ceilingMs)).toBeLessThan(
			ceilingMs
		);
	});
});

describe('normalizeItemName', () => {
	it('strips version numbers', () => {
		expect(normalizeItemName('React 18.2.0')).toBe('react');
	});

	it('strips common tech suffixes', () => {
		expect(normalizeItemName('Express.js Framework')).toBe('express');
	});

	it('lowercases', () => {
		expect(normalizeItemName('MyTool')).toBe('mytool');
	});

	it('returns empty for empty input', () => {
		expect(normalizeItemName('')).toBe('');
	});
});

describe('createItemLookupIndex', () => {
	it('indexes by slug, url, name, and normalized url', () => {
		const items = [item({ slug: 'cursor', name: 'Cursor', source_url: 'https://cursor.sh' })];
		const index = createItemLookupIndex(items);

		expect(index.has('slug:cursor')).toBe(true);
		expect(index.has('url:https://cursor.sh')).toBe(true);
		expect(index.has('name:cursor')).toBe(true);
		expect(index.has('nurl:cursor.sh')).toBe(true);
	});

	it('handles items without slug', () => {
		const items = [item({ slug: undefined, name: 'NoSlug' })];
		const index = createItemLookupIndex(items);
		expect(index.has('name:noslug')).toBe(true);
	});
});

describe('isItemDuplicate', () => {
	it('detects duplicate by slug', () => {
		const index = createItemLookupIndex([item({ slug: 'cursor' })]);
		expect(isItemDuplicate(item({ slug: 'cursor' }), index)).toBe(true);
	});

	it('detects duplicate by source_url', () => {
		const index = createItemLookupIndex([item({ source_url: 'https://cursor.sh' })]);
		expect(isItemDuplicate(item({ source_url: 'https://cursor.sh' }), index)).toBe(true);
	});

	it('detects duplicate by normalized name', () => {
		const index = createItemLookupIndex([item({ name: 'Cursor' })]);
		expect(
			isItemDuplicate(item({ name: 'Cursor', slug: 'different-slug', source_url: 'https://other.com' }), index)
		).toBe(true);
	});

	it('detects duplicate by normalized URL (www vs non-www)', () => {
		const index = createItemLookupIndex([item({ source_url: 'https://www.cursor.sh/' })]);
		expect(isItemDuplicate(item({ slug: 'x', name: 'X', source_url: 'https://cursor.sh' }), index)).toBe(true);
	});

	it('returns false for non-duplicate', () => {
		const index = createItemLookupIndex([
			item({ slug: 'cursor', name: 'Cursor', source_url: 'https://cursor.sh' })
		]);
		expect(
			isItemDuplicate(
				item({ slug: 'vscode', name: 'VS Code', source_url: 'https://code.visualstudio.com' }),
				index
			)
		).toBe(false);
	});
});

describe('filterNewItemsManually', () => {
	it('filters out duplicates', () => {
		const existing = [
			item({ slug: 'a', name: 'A', source_url: 'https://a.com' }),
			item({ slug: 'b', name: 'B', source_url: 'https://b.com' })
		];
		const newItems = [
			item({ slug: 'a', name: 'A', source_url: 'https://a.com' }),
			item({ slug: 'c', name: 'C', source_url: 'https://c.com' })
		];
		const result = filterNewItemsManually(existing, newItems);
		expect(result).toHaveLength(1);
		expect(result[0].slug).toBe('c');
	});

	it('returns all items when no existing', () => {
		const newItems = [item({ slug: 'a' }), item({ slug: 'b' })];
		expect(filterNewItemsManually([], newItems)).toHaveLength(2);
	});

	it('returns empty for empty new items', () => {
		expect(filterNewItemsManually([item()], [])).toEqual([]);
	});

	it('handles URL-based duplicates', () => {
		const existing = [item({ source_url: 'https://example.com' })];
		const newItems = [item({ slug: 'different', name: 'Different', source_url: 'https://example.com' })];
		expect(filterNewItemsManually(existing, newItems)).toHaveLength(0);
	});
});
