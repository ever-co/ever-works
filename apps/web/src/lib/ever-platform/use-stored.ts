'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { readStored, writeStored } from './licence-suggestions';

/**
 * A value of `localStorage`, read the way that agrees with the server render.
 *
 * `undefined` on the server and while the page hydrates (not read yet), then
 * what the browser holds (`null`: nothing stored). A component that shows a
 * dismissible suggestion renders nothing for `undefined`, so a person who
 * dismissed it never sees it flash, and the server and the first client render
 * are the same. A change made in another tab of the same browser arrives too.
 */
const listeners = new Map<string, Set<() => void>>();

function subscribe(key: string, listener: () => void): () => void {
    const forKey = listeners.get(key) ?? new Set<() => void>();
    forKey.add(listener);
    listeners.set(key, forKey);
    const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) listener();
    };
    window.addEventListener('storage', onStorage);
    return () => {
        forKey.delete(listener);
        if (forKey.size === 0) listeners.delete(key);
        window.removeEventListener('storage', onStorage);
    };
}

const notYetRead = () => undefined;

export function useStored(key: string): string | null | undefined {
    const subscribeToKey = useCallback((listener: () => void) => subscribe(key, listener), [key]);
    const read = useCallback(() => readStored(key), [key]);
    return useSyncExternalStore<string | null | undefined>(subscribeToKey, read, notYetRead);
}

/** Stores `value` under `key` and tells every component of this page that reads it. */
export function setStored(key: string, value: string): void {
    writeStored(key, value);
    listeners.get(key)?.forEach((listener) => listener());
}
