// Figures are big inline SVGs pointing at image files under /figs. Only a few questions
// carry one, so the figure data loads as its own small chunk the first time it is needed
// instead of riding along in the main bundle.
import React, { useEffect, useState } from 'react';

let cache: Record<string, string> | null = null;
let pending: Promise<Record<string, string>> | null = null;

function load(): Promise<Record<string, string>> {
    if (cache) return Promise.resolve(cache);
    if (!pending) pending = import('./figures').then((m) => { cache = m.FIGURES as Record<string, string>; return cache; });
    return pending;
}

export function Figure({ name }: { name?: string | null }) {
    const [html, setHtml] = useState(() => (cache && name ? cache[name] || '' : ''));
    useEffect(() => {
        if (!name) { setHtml(''); return; }
        let alive = true;
        void load().then((m) => { if (alive) setHtml(m[name] || ''); }).catch(() => { pending = null; });
        return () => { alive = false; };
    }, [name]);
    if (!name || !html) return null;
    return <div className="qz-fig" dangerouslySetInnerHTML={{ __html: html }} />;
}
