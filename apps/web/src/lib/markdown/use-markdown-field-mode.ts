'use client';

import { useCallback, useSyncExternalStore } from 'react';

/** How a `MarkdownField` shows its value: the rich (WYSIWYG) editor or the Markdown source. */
export type MarkdownFieldMode = 'rich' | 'markdown';

/**
 * The browser-wide choice, so someone who prefers Markdown (a developer) gets
 * Markdown in every field without switching each one. Versioned like the
 * app's other stored settings; nothing else is stored.
 */
export const MARKDOWN_FIELD_MODE_STORAGE_KEY = 'ever-works:markdown-field-mode:v1';

const listeners = new Set<() => void>();

function readStoredMode(): MarkdownFieldMode | null {
    try {
        const stored = window.localStorage.getItem(MARKDOWN_FIELD_MODE_STORAGE_KEY);
        return stored === 'rich' || stored === 'markdown' ? stored : null;
    } catch {
        // Storage blocked (privacy mode, a sandboxed frame): no preference.
        return null;
    }
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
        if (event.key === MARKDOWN_FIELD_MODE_STORAGE_KEY) listener();
    };
    window.addEventListener('storage', onStorage);
    return () => {
        listeners.delete(listener);
        window.removeEventListener('storage', onStorage);
    };
}

/**
 * The stored mode (`null`: none chosen yet, and always `null` on the server
 * and in the first client render, so hydration matches) and a setter that
 * stores a new choice and tells every field on the page.
 */
export function useMarkdownFieldModePreference(): [
    MarkdownFieldMode | null,
    (mode: MarkdownFieldMode) => void,
] {
    const preference = useSyncExternalStore(subscribe, readStoredMode, () => null);
    const setPreference = useCallback((mode: MarkdownFieldMode) => {
        try {
            window.localStorage.setItem(MARKDOWN_FIELD_MODE_STORAGE_KEY, mode);
        } catch {
            // Not stored; the field still switches.
        }
        for (const listener of listeners) listener();
    }, []);
    return [preference, setPreference];
}

const subscribeNever = () => () => undefined;

/** `false` on the server and during hydration, `true` once the field runs in the browser. */
export function useIsClient(): boolean {
    return useSyncExternalStore(
        subscribeNever,
        () => true,
        () => false,
    );
}
