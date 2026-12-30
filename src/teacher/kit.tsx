import React from 'react';

// The page used to run inside the Files viewer, which provided these. Hosted on its own
// origin, the same helpers are plain: a card wrapper, a router passthrough, and browser
// storage that actually persists (the sandboxed frame blocked it).
export function FileCard({ children }: { children: React.ReactNode }) {
    return <div className="file-card">{children}</div>;
}
export function FileRouter({ children }: { children: React.ReactNode }) {
    return <>{children}</>;
}
export function useLocalState<T>(key: string, initial: T): [T | null, (v: T) => void, { ready: boolean }] {
    const [value, setValue] = React.useState<T | null>(() => {
        try {
            const raw = localStorage.getItem(key);
            return raw ? (JSON.parse(raw) as T) : initial;
        } catch { return initial; }
    });
    const write = React.useCallback((v: T) => {
        setValue(v);
        try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage full */ }
    }, [key]);
    return [value, write, { ready: true }];
}
