import { describe, expect, it } from 'vitest';
import { tapStreamUsage, usageOf, usageOfAnswer, type EverAiUsage } from '../usage';

/** The usage Ever Platform reports: the tokens and the credits it debited. */
describe('usageOf / usageOfAnswer', () => {
	it('reads the tokens and the credits', () => {
		expect(usageOf({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, credits: 3 })).toEqual({
			promptTokens: 10,
			completionTokens: 4,
			totalTokens: 14,
			credits: 3
		});
	});

	it('no credits stated: none made up; no total: the sum', () => {
		expect(usageOf({ prompt_tokens: 10, completion_tokens: 4 })).toEqual({
			promptTokens: 10,
			completionTokens: 4,
			totalTokens: 14
		});
		expect(usageOf({ prompt_tokens: 1, completion_tokens: 1, credits: -1 })).not.toHaveProperty('credits');
		expect(usageOf({ prompt_tokens: 1, completion_tokens: 1, credits: 'x' })).not.toHaveProperty('credits');
	});

	it('not a usage object: null', () => {
		expect(usageOf(null)).toBeNull();
		expect(usageOf([1])).toBeNull();
		expect(usageOfAnswer('not json')).toBeNull();
		expect(usageOfAnswer(JSON.stringify({ choices: [] }))).toBeNull();
		expect(usageOfAnswer(JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } }))).toMatchObject({
			totalTokens: 3
		});
	});
});

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	return new Response(stream).text();
}

function streamOf(pieces: readonly string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const piece of pieces) controller.enqueue(encoder.encode(piece));
			controller.close();
		}
	});
}

describe('tapStreamUsage', () => {
	const chunk = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
	const usage = `data: ${JSON.stringify({
		choices: [],
		usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, credits: 1 }
	})}\n\n`;

	it('passes every byte through and reports the usage chunk', async () => {
		const text = [chunk('Hel'), chunk('lo'), usage, 'data: [DONE]\n\n'].join('');
		const seen: EverAiUsage[] = [];
		const out = await readAll(tapStreamUsage(streamOf([text]), (u) => seen.push(u)));
		expect(out).toBe(text);
		expect(seen).toEqual([{ promptTokens: 9, completionTokens: 2, totalTokens: 11, credits: 1 }]);
	});

	it('a usage chunk split across reads, and a last line with no newline', async () => {
		const whole = [chunk('Hi'), usage].join('');
		const cut = whole.length - 20;
		const seen: EverAiUsage[] = [];
		await readAll(tapStreamUsage(streamOf([whole.slice(0, cut), whole.slice(cut)]), (u) => seen.push(u)));
		expect(seen).toHaveLength(1);

		const unterminated: EverAiUsage[] = [];
		await readAll(tapStreamUsage(streamOf([usage.trimEnd()]), (u) => unterminated.push(u)));
		expect(unterminated).toHaveLength(1);
	});

	it('a stream with no usage reports none', async () => {
		const seen: EverAiUsage[] = [];
		await readAll(tapStreamUsage(streamOf([chunk('x'), 'data: [DONE]\n\n']), (u) => seen.push(u)));
		expect(seen).toEqual([]);
	});
});
