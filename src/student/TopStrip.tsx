import React from 'react';

export function TopStrip({ left, right }: { left?: string; right?: string }) {
    return <div className="qz-strip">
        <div className="qz-strip-brand">
            <span className="qz-strip-title">الأستاذ عبدالله محمد عامر</span>
        </div>
        <div className="qz-strip-meta">
            {left && <span className="qz-chip">{left}</span>}
            {right && <span className="qz-chip qz-muted">{right}</span>}
        </div>
    </div>;
}
