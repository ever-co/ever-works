import { describe, expect, it } from 'vitest';
import { escapeMarkdownText, type TextPosition } from './markdown-text';

const MID_LINE: TextPosition = { startsLine: false, endsLine: false };
const WHOLE_LINE: TextPosition = { startsLine: true, endsLine: true };

describe('escapeMarkdownText', () => {
    it.each([
        ['p95 < 200 ms', 'p95 < 200 ms'],
        ['x > y, A -> B, a <-> b, a <= b, 1 < 2', 'x > y, A -> B, a <-> b, a <= b, 1 < 2'],
        ['AT&T, Q&A, a & b, &&, &nbsp, & ;', 'AT&T, Q&A, a & b, &&, &nbsp, & ;'],
        ['emoji 🚀 < ✨', 'emoji 🚀 < ✨'],
    ])('writes %j as typed', (text, written) => {
        expect(escapeMarkdownText(text, WHOLE_LINE)).toBe(written);
    });

    it.each([
        ['&lt;', '&amp;lt;'],
        ['&amp;', '&amp;amp;'],
        ['&#60;', '&amp;#60;'],
        ['&#x3C; &#X3c;', '&amp;#x3C; &amp;#X3c;'],
        ['&CounterClockwiseContourIntegral;', '&amp;CounterClockwiseContourIntegral;'],
    ])('escapes the & of a character reference: %j', (text, written) => {
        expect(escapeMarkdownText(text, MID_LINE)).toBe(written);
    });

    it.each([
        ['<b>', '&lt;b>'],
        ['x<y', 'x&lt;y'],
        ['</p>', '&lt;/p>'],
        ['<!-- c -->', '&lt;!-- c -->'],
        ['<![CDATA[x]]>', '&lt;![CDATA[x]]>'],
        ['<?php ?>', '&lt;?php ?>'],
        ['<https://ever.works>', '&lt;https://ever.works>'],
        ['<1.team+x@ever.works>', '&lt;1.team+x@ever.works>'],
        ['<-x@y.z>', '&lt;-x@y.z>'],
    ])('escapes a < that could open HTML or an autolink: %j', (text, written) => {
        expect(escapeMarkdownText(text, MID_LINE)).toBe(written);
    });

    it('escapes a < that ends the text only when more of the line follows', () => {
        expect(escapeMarkdownText('a <', WHOLE_LINE)).toBe('a <');
        expect(escapeMarkdownText('a <', MID_LINE)).toBe('a &lt;');
    });

    it('escapes a > only where it starts a line', () => {
        expect(escapeMarkdownText('> quote?', WHOLE_LINE)).toBe('&gt; quote?');
        expect(escapeMarkdownText('  \t> quote?', WHOLE_LINE)).toBe('  \t&gt; quote?');
        expect(escapeMarkdownText('> mid-line', MID_LINE)).toBe('> mid-line');
        expect(escapeMarkdownText('a\n> b', MID_LINE)).toBe('a\n&gt; b');
        expect(escapeMarkdownText('a > b >', WHOLE_LINE)).toBe('a > b >');
    });
});
