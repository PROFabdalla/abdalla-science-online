import React, { useEffect, useState } from 'react';
import { FileCard, useLocalState } from './kit';
import { Student } from './Student';
import { TopStrip } from './TopStrip';

const CLASSES = ['أ', 'ب', 'ج', 'د', 'ه', 'و', 'ز', 'ح'];

type Route =
    | { view: 'bad' }
    | { view: 'join'; room: string }
    | { view: 'play'; room: string; sid: string; name: string; cls: string };

// The viewer hands the page a fragment it has already encoded once, so read the room code
// tolerantly instead of trusting a single shape.
function readHash(): { raw: string; decoded: string } {
    const raw = (typeof location !== 'undefined' ? location.hash : '').replace(/^#/, '');
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
    return { raw, decoded };
}
function roomFromHash(): string {
    const { raw, decoded } = readHash();
    for (const c of [decoded, raw]) {
        const m = c.match(/[?&#]?r=([A-Za-z0-9]{4,16})/);
        if (m) return m[1].toUpperCase();
    }
    // the viewer keeps a query parameter when it redirects to the canonical link,
    // but drops the fragment, so the teacher's link carries the room as ?r=
    try {
        const q = new URLSearchParams(location.search).get('r');
        if (q) return q.toUpperCase();
    } catch { /* ignore */ }
    return '';
}
function parseHash(): Route {
    const { raw, decoded } = readHash();
    const room = roomFromHash();
    if (!room) return { view: 'bad' };
    const p = new URLSearchParams(raw.indexOf('=') === -1 ? decoded : raw);
    if (p.get('s')) return { view: 'play', room, sid: p.get('s') || '', name: p.get('n') || '', cls: p.get('c') || 'أ' };
    return { view: 'join', room };
}
// The hosted page runs in a sandboxed frame where browser storage throws, so a refresh
// cannot read a saved id. Deriving the id from the name and class keeps a returning child
// on their own row with their points, instead of creating a second row at zero.
function sidFor(name: string, cls: string): string {
    const raw = (name + '|' + cls).replace(/\s+/g, ' ').trim();
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < raw.length; i++) {
        const c = raw.charCodeAt(i);
        h1 = (h1 ^ c) * 0x01000193 >>> 0;
        h2 = (h2 + c * (i + 7)) >>> 0;
    }
    return 's' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
function go(hash: string) {
    try { location.hash = hash; } catch { /* ignore */ }
}
function joinName(first: string, father: string, family: string): string {
    return [first, father, family].map((x) => x.trim()).filter(Boolean).join(' ');
}

export function App() {
    const [route, setRoute] = useState<Route>(() => parseHash());
    const [saved, setSaved, savedState] = useLocalState<any>('g3sci-student-v3', null);
    const [first, setFirst] = useState('');
    const [father, setFather] = useState('');
    const [family, setFamily] = useState('');
    const [cls, setCls] = useState('أ');
    const [err, setErr] = useState('');

    useEffect(() => {
        const onHash = () => setRoute(parseHash());
        addEventListener('hashchange', onHash);
        return () => removeEventListener('hashchange', onHash);
    }, []);

    // Once a child has registered on this device, the name is theirs: a refresh, a reload or
    // coming back through the link walks straight in as the same student, with no second
    // sign-in and no way to change the name.
    useEffect(() => {
        if (!savedState.ready) return;
        if (!saved || !saved.sid || !saved.name) return;
        if (route.view === 'bad') return;
        const room = route.room;
        if (route.view === 'play' && route.sid === saved.sid && route.name === saved.name) return;
        const next: Route = { view: 'play', room, sid: String(saved.sid), name: String(saved.name), cls: String(saved.cls || 'أ') };
        setRoute(next);
        go(`r=${room}&s=${saved.sid}&n=${encodeURIComponent(String(saved.name))}&c=${encodeURIComponent(String(saved.cls || 'أ'))}`);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [savedState.ready, saved, route.view]);

    if (route.view === 'play') {
        return <FileCard>
            <Student room={route.room} sid={route.sid} name={route.name} cls={route.cls} />
        </FileCard>;
    }

    if (route.view === 'bad') {
        return <FileCard>
            <div className="qz-page qz-stage" dir="rtl">
                <TopStrip />
                <div className="qz-join">
                    <p className="qz-trophy" aria-hidden="true">🏆</p>
                    <h1>مسابقة علوم الصف الثالث</h1>
                    <p className="qz-small">هذا الرابط ناقص. افتح الرابط الذي أرسله لك الأستاذ من جديد — لا تحتاج رمزًا.</p>
                </div>
            </div>
        </FileCard>;
    }

    const start = () => {
        const a = first.trim(), b = father.trim(), c = family.trim();
        if (a.length < 2 || b.length < 2 || c.length < 2) { setErr('اكتب الاسم الأول واسم الأب واسم العائلة.'); return; }
        setErr('');
        const name = joinName(a, b, c);
        const sid = sidFor(name, cls);
        setSaved({ sid, name, first: a, father: b, family: c, cls });
        go(`r=${route.room}&s=${sid}&n=${encodeURIComponent(name)}&c=${encodeURIComponent(cls)}`);
        setRoute({ view: 'play', room: route.room, sid, name, cls });
    };

    return <FileCard>
        <div className="qz-page qz-stage" dir="rtl">
            <TopStrip />
            <div className="qz-join">
                <p className="qz-trophy" aria-hidden="true">🏆</p>
                <p className="qz-kicker">مسابقة العلوم الكبرى · الصف الثالث</p>
                <h1>سجّل اسمك وابدأ المنافسة</h1>
                <p className="qz-small">الاسم الأول واسم الأب واسم العائلة. لا تحتاج بريدًا ولا رمزًا، والاسم يُحفظ بعد الدخول.</p>
                <label className="qz-small" htmlFor="f1">الاسم الأول</label>
                <input id="f1" value={first} onChange={(e) => setFirst(e.target.value)} placeholder="مثال: سلمى" maxLength={24} autoComplete="off" />
                <label className="qz-small" htmlFor="f2">اسم الأب</label>
                <input id="f2" value={father} onChange={(e) => setFather(e.target.value)} placeholder="مثال: محمد" maxLength={24} autoComplete="off" />
                <label className="qz-small" htmlFor="f3">اسم العائلة</label>
                <input id="f3" value={family} onChange={(e) => setFamily(e.target.value)} placeholder="مثال: العمري" maxLength={24} autoComplete="off"
                    onKeyDown={(e) => { if (e.key === 'Enter') start(); }} />
                <label className="qz-small">الفصل</label>
                <div className="qz-classes-pick">
                    {CLASSES.map((c) => <button key={c} type="button" className={cls === c ? 'qz-mini qz-mini-on' : 'qz-mini'} onClick={() => setCls(c)}>{c}</button>)}
                </div>
                <button type="button" className="qz-btn qz-primary qz-enter" onClick={start}>ادخل المسابقة</button>
                {err && <p className="qz-bad qz-small">{err}</p>}
            </div>
        </div>
    </FileCard>;
}
