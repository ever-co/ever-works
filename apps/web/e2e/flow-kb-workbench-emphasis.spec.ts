import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { loadSeededTestUser } from './helpers/seeded-test-user';
import { API_BASE, authedHeaders, createWorkViaAPI, loginViaAPI } from './helpers/api';
import { seedKbMarkdownDoc } from './helpers/kb-fixtures';

/**
 * The KB workbench editor saves Markdown through tiptap-markdown 0.9, which
 * wrote a stray delimiter for emphasis Markdown cannot express as shown:
 * bolding only the final "." of a sentence autosaved `celebrate.**`. The
 * editor's `RepresentableEmphasis` extension drops (or trims) such emphasis
 * in the document, so what autosaves is what the editor shows. Ordinary
 * bold still autosaves as `**word**`.
 */

const KB_E2E_LIVE_SKIP = process.env.KB_E2E_LIVE_SKIP === '1';

function runId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function fetchDocBody(
    request: APIRequestContext,
    token: string,
    workId: string,
    docId: string,
): Promise<string> {
    const res = await request.get(`${API_BASE}/api/works/${workId}/kb/documents/${docId}`, {
        headers: authedHeaders(token),
    });
    if (!res.ok()) throw new Error(`fetchDocBody failed (${res.status()}): ${await res.text()}`);
    return ((await res.json()) as { body: string }).body;
}

/** Open a seeded doc in the workbench and wait for its body in the editor. */
async function openDoc(page: Page, workId: string, path: string, expected: string) {
    await page.goto(`/en/works/${workId}/kb/${path}`, { waitUntil: 'domcontentloaded' });
    const editorBody = page.getByTestId('kb-tiptap-editor-body');
    await expect(editorBody).toBeVisible({ timeout: 60_000 });
    await expect(editorBody).toContainText(expected, { timeout: 60_000 });
    return editorBody;
}

/**
 * Select `[from, to)` of the first editor text that contains `needle`, through
 * the DOM selection (ProseMirror follows it). Keyboard-driven selection lost
 * a key press now and then while the autosave re-rendered the page.
 */
async function selectInEditor(page: Page, needle: string, from: number, to: number) {
    const editorBody = page.getByTestId('kb-tiptap-editor-body');
    await editorBody.focus();
    await editorBody.evaluate(
        (root, args) => {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const index = (node.textContent ?? '').indexOf(args.needle);
                if (index < 0) continue;
                const range = document.createRange();
                range.setStart(node, index + args.from);
                range.setEnd(node, index + args.to);
                const selection = window.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
                return;
            }
            throw new Error(`"${args.needle}" is not in the editor`);
        },
        { needle, from, to },
    );
    // ProseMirror reads the DOM selection on `selectionchange`.
    await expect
        .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
        .toBe(needle.slice(from, to));
}

test.describe('KB workbench editor — emphasis Markdown can write', () => {
    test.beforeEach(() => {
        test.skip(
            KB_E2E_LIVE_SKIP,
            'KB_E2E_LIVE_SKIP=1: the workbench fixture pipeline requires a reachable in-process API. Unset to run.',
        );
    });

    test('bolding only the final "." autosaves no stray `**`; bolding a word autosaves `**word**`', async ({
        page,
        request,
    }) => {
        test.setTimeout(180_000);
        const id = runId();
        const seeded = loadSeededTestUser();
        const { access_token } = await loginViaAPI(request, {
            email: seeded.email,
            password: seeded.password,
        });
        const { id: workId } = await createWorkViaAPI(request, access_token, {
            name: `KB Emphasis ${id}`,
        });
        const doc = await seedKbMarkdownDoc(request, access_token, workId, {
            filename: `emphasis-${id}.md`,
            body: `# Emphasis ${id}\n\nThen celebrate.\n`,
            targetClass: 'brand',
        });

        const editorBody = await openDoc(page, workId, doc.path, 'Then celebrate.');

        // 1. Select the final "." alone and press Mod+B. Markdown cannot write
        //    `celebrate**.**`; the old serializer autosaved `celebrate.**`.
        await selectInEditor(page, 'Then celebrate.', 14, 15);
        await page.keyboard.press('ControlOrMeta+B');
        // A text edit after it so an autosave surely runs.
        await selectInEditor(page, 'Then celebrate.', 15, 15);
        await page.keyboard.press('Enter');
        await page.keyboard.type('Plain line after');
        await expect(editorBody).toContainText('Plain line after');

        await expect
            .poll(() => fetchDocBody(request, access_token, workId, doc.documentId), {
                timeout: 30_000,
            })
            .toContain('Plain line after');
        const afterPeriod = await fetchDocBody(request, access_token, workId, doc.documentId);
        expect(afterPeriod).toContain('Then celebrate.');
        expect(afterPeriod).not.toContain('**');

        // 2. A whole word still saves bold.
        await selectInEditor(page, 'Plain line after', 11, 16);
        await page.keyboard.press('ControlOrMeta+B');
        await expect
            .poll(() => fetchDocBody(request, access_token, workId, doc.documentId), {
                timeout: 30_000,
            })
            .toContain('Plain line **after**');
    });
});
