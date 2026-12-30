import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtClock, sameAnswer } from './util';
import { verifyEvent, fingerprint, joinBus, roomRoot, keyFor, Bus, registerStudent, setRoomClosedHandler } from './sync';
import { Figure } from './figs';
import { TopStrip } from './TopStrip';

interface Payload {
    kind: 'q'; qi: number; phase: 'idle' | 'open' | 'closed' | 'revealed'; deadline: number | null; start: number | null; teacherNow: number;
    lesson: string; unit: string; emoji: string; n: number; total: number; text: string; type: 'c' | 'f';
    options: string[]; page: string; fig: string | null; answer?: string;
}

export function Student({ room, sid, name, cls }: { room: string; sid: string; name: string; cls: string }) {
    const [q, setQ] = useState<Payload | null>(null);
    const [phase, setPhase] = useState<'wait' | 'open' | 'closed' | 'revealed'>('wait');
    const [deadline, setDeadline] = useState<number | null>(null);
    const [skew, setSkew] = useState(0);
    const [ann, setAnn] = useState<{ text: string; tone: string } | null>(null);
    const [val, setVal] = useState('');
    const [results, setResults] = useState<Record<string, 0 | 1>>({});
    const [link, setLink] = useState<'starting' | 'live' | 'retry' | 'poll'>('starting');
    const [closed, setClosed] = useState(false);
    useEffect(() => { setRoomClosedHandler(() => setClosed(true)); }, []);
    const [fp, setFp] = useState('');
    const [roster, setRoster] = useState<{ sid: string; name: string; pts: number }[]>([]);
    const [now, setNow] = useState(Date.now());
    const [sending, setSending] = useState<'idle' | 'sending' | 'sent'>('idle');
    // the help lifeline: the teacher's console picks one wrong choice to drop, because the
    // correct answer is never sent to a student's device before the reveal
    const [helped, setHelped] = useState<Record<number, number[]>>({});
    const [asked, setAsked] = useState<Record<number, boolean>>({});
    const busRef = useRef<Bus | null>(null);
    const lastQid = useRef<string>('');
    const answers = useRef<Record<string, string>>({});

    useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);

    const sendStudent = useCallback(async (obj: any) => { busRef.current?.pub('ev', { k: 'S', ...obj }); }, []);

    useEffect(() => {
        let feed: Bus | null = null;
        let cancelled = false;
        let pinned: { x: string; y: string } | null = null;
        let beat: any = null;
        const onTeacher = async (o: any) => {
            if (!o || o.k !== 'T') return;
            const { sig, pub, ...rest } = o;
            if (!pub || !sig) return;
            const okSig = await verifyEvent(pub, rest, sig);
            if (!okSig) return;
            if (!pinned) { pinned = pub; setFp(fingerprint(pub)); }
            else if (pinned.x !== pub.x || pinned.y !== pub.y) return;
            const b = o.body || {};
            if (o.kind === 'q') {
                const p = b as Payload;
                setQ(p);
                setPhase(p.phase as any);
                setDeadline(p.deadline);
                setSkew(Number(p.teacherNow || Date.now()) - Date.now());
                if (p.phase === 'revealed' && p.answer) {
                    const mine = answers.current['q' + p.qi];
                    if (mine) setResults((prev) => (prev[String(p.qi)] === undefined ? { ...prev, [String(p.qi)]: sameAnswer(p.answer!, mine) ? 1 : 0 } : prev));
                }
                if (lastQid.current !== String(p.qi)) {
                    lastQid.current = String(p.qi);
                    setVal(answers.current['q' + p.qi] || '');
                    setSending('idle');
                }
                setAnn(null);
            } else if (o.kind === 'ann') {
                setAnn({ text: String(b.text || ''), tone: String(b.tone || 'note') });
                if (b.tone === 'lesson-end' || b.tone === 'end') { setPhase('wait'); setQ(null); }
            } else if (o.kind === 'roster') {
                setRoster(Array.isArray(b.students) ? b.students : []);
            } else if (o.kind === 'help') {
                const qi = Number(b.qi);
                if (String(b.sid) === sid && typeof b.drop === 'number') {
                    setHelped((prev) => ({ ...prev, [qi]: Array.from(new Set([...(prev[qi] || []), Number(b.drop)])) }));
                }
            } else if (o.kind === 'you') {
                if (String(b.sid) === sid) setResults(b.results || {});
            } else if (o.kind === 'ov') {
                if (String(b.sid) === sid && b.qi !== undefined) setResults((prev) => ({ ...prev, [String(b.qi)]: b.ok === 1 ? 1 : 0 }));
            }
        };
        (async () => {
            const root = await roomRoot(room);
            const key = await keyFor(room, root);
            if (cancelled) return;
            // the server keeps this child's row, so coming back keeps their name and points
            await registerStudent({ code: room, sid, name, cls });
            if (cancelled) return;
            feed = joinBus(root, key, (o) => { void onTeacher(o); }, setLink);
            busRef.current = feed;
            await sendStudent({ kind: 'join', sid, name, cls, ts: Date.now() });
            beat = setInterval(() => { void sendStudent({ kind: 'beat', sid, name, cls, ts: Date.now() }); }, 90000);
        })();
        return () => { cancelled = true; if (beat) clearInterval(beat); feed?.close(); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [room, sid]);

    const remaining = deadline ? deadline - (now + skew) : 0;
    const locked = phase !== 'open' || remaining <= 0;
    const myResult = q ? results[String(q.qi)] : undefined;
    const progress = q && deadline && q.start ? remaining / Math.max(1, deadline - q.start) : 0;
    const myRow = useMemo(() => roster.find((r) => r.sid === sid), [roster, sid]);
    const score = myRow ? myRow.pts : Object.values(results).filter((x) => x === 1).length;

    const askHelp = () => {
        if (!q || locked) return;
        if ((helped[q.qi] || []).length || asked[q.qi]) return;
        setAsked((prev) => ({ ...prev, [q.qi]: true }));
        void sendStudent({ kind: 'help', sid, qi: q.qi });
    };
    const dropped = q ? helped[q.qi] || [] : [];

    const submit = (next: string) => {
        if (!q || locked) return;
        setVal(next);
        answers.current['q' + q.qi] = next;
        void sendStudent({ kind: 'ans', sid, qi: q.qi, val: next, ts: Date.now() });
        setSending('sent');
    };

    return <div className="qz-page qz-stage" dir="rtl">
        <TopStrip />
        {closed && <div className="qz-banner" dir="rtl">انتهت هذه المسابقة. اطلب من الأستاذ رابطًا جديدًا.</div>}
        <div className="qz-app">
            <aside className="qz-rail" aria-label="الطلاب">
                <div className="qz-clock">
                    <svg viewBox="0 0 64 64" className="qz-ring" aria-hidden="true">
                        <circle cx="32" cy="32" r="27" className="qz-ring-bg" />
                        <circle cx="32" cy="32" r="27" className={locked ? 'qz-ring-fg qz-ring-idle' : 'qz-ring-fg'}
                            strokeDasharray={`${Math.max(0, Math.min(1, progress)) * 169.6} 169.6`} />
                    </svg>
                    <span className="qz-ring-label">{q && phase === 'open' && remaining > 0 ? fmtClock(remaining) : '—'}</span>
                </div>
                <div className="qz-railhead"><h2>الطلاب</h2><span className="qz-count">{roster.length}</span></div>
                <div className="qz-roster">
                    {roster.length === 0 && <p className="qz-small qz-muted">لا أحد بعد.</p>}
                    {roster.map((r, i) => <div key={r.sid} className={r.sid === sid ? 'qz-row qz-row-on' : 'qz-row'}>
                        <span className={i < 3 ? 'qz-rank qz-rank-' + (i + 1) : 'qz-rank'}>{i + 1}</span>
                        <span className="qz-row-name">{r.name}</span>
                        <span className="qz-row-pts">{r.pts}</span>
                    </div>)}
                </div>
            </aside>

            <main className="qz-main">
                <header className="qz-student-head">
                    <div>
                        <p className="qz-kicker">فصل {cls}</p>
                        <p className="qz-who">{name}</p>
                    </div>
                    <div className="qz-score">
                        <span className="qz-score-num">{score}</span>
                        <span className="qz-small qz-muted">نقطة</span>
                    </div>
                </header>

                {ann && <div className={ann.tone === 'note' ? 'qz-banner' : 'qz-banner qz-banner-strong'}><p>{ann.text}</p></div>}

                {!q && !ann && <div className="qz-wait">
                    <div className="qz-wait-ring" aria-hidden="true" />
                    <p className="qz-wait-title">استعد…</p>
                    <p className="qz-small">سيظهر السؤال هنا لحظة ما يفتحه الأستاذ. لا تغلق الصفحة.</p>
                </div>}

                {q && <div className="qz-qcard">
                    <div className="qz-lifeline">
                        <button type="button" className="qz-help" onClick={askHelp}
                            disabled={locked || dropped.length > 0 || !!asked[q.qi]}>
                            <span className="qz-help-icon" aria-hidden="true">🆘</span>
                            <span>{dropped.length ? 'حُذفت إجابة خاطئة' : asked[q.qi] ? 'جارٍ المساعدة…' : 'مساعدة: احذف إجابة خاطئة'}</span>
                        </button>
                        {dropped.length > 0 && <span className="qz-help-note">بمساعدة الأستاذ — تبقى إجابتك بيدك</span>}
                    </div>
                    <div className="qz-qhead">
                        <div>
                            <p className="qz-kicker">{q.emoji} {q.unit}</p>
                            <h2>{q.lesson}</h2>
                            <p className="qz-small qz-muted">سؤال {q.n} من {q.total}</p>
                        </div>
                    </div>

                    <p className="qz-qtext">{q.text}</p>
                    <Figure name={q.fig} />
                    <div className="qz-answers">
                        {q.type === 'f'
                            ? <div className="qz-bank">
                                <p className="qz-bank-title">اختر الإجابة من هذه الكلمات</p>
                                <div className="qz-bank-list">
                                    {q.options.map((o, i) => dropped.includes(i) ? null : <button key={i} type="button"
                                        className={val === o ? 'qz-bank-opt qz-bank-opt-on' : 'qz-bank-opt'}
                                        aria-pressed={val === o} disabled={locked} onClick={() => submit(o)}>{o}</button>)}
                                </div>
                            </div>
                            : <ul className="qz-options">
                                {q.options.map((o, i) => dropped.includes(i) ? null : <li key={i}>
                                    <button type="button" className={val === o ? 'qz-opt qz-opt-on' : 'qz-opt'} aria-pressed={val === o}
                                        disabled={locked} onClick={() => submit(o)}>
                                        <span className="qz-opt-letter">{['أ', 'ب', 'ج', 'د'][i] || i + 1}</span>
                                        <span>{o}</span>
                                    </button>
                                </li>)}
                            </ul>}
                    </div>

                    <p className="qz-status" role="status">
                        {locked ? 'انتهى الوقت - يمكنك المشاهدة فقط.'
                            : sending === 'sent' ? 'تم استلام إجابتك.' : 'اختر الإجابة قبل انتهاء الوقت.'}
                    </p>

                    {phase === 'revealed' && q.answer && <div className="qz-reveal">
                        <p>الإجابة الصحيحة: <b>{q.answer}</b></p>
                        {myResult !== undefined && <p className={myResult ? 'qz-good' : 'qz-bad'}>{myResult ? 'إجابتك صحيحة ✓' : 'إجابتك غير صحيحة ✗'}</p>}
                        {myResult === undefined && <p className="qz-small qz-muted">لم تسجّل إجابة على هذا السؤال.</p>}
                    </div>}
                </div>}
            </main>
        </div>
        <footer className="qz-foot">
            <span className="qz-small">{link === 'live' ? '● متصل' : '○ جارٍ الاتصال…'}{fp ? ' · الأستاذ ' + fp : ''}</span>
            <span className="qz-small">مسابقة مباشرة · لا تغلق الصفحة</span>
        </footer>
    </div>;
}
