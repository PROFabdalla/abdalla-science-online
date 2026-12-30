import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ALL, LESSONS, isCorrect, fmtClock, optionsFor, Question, setLessons, bankLessons } from './logic';
import { TopStrip } from './TopStrip';
import { useLocalState } from './kit';
import { newTeacherKey, signEvent, joinBus, roomRoot, keyFor, Bus, newRoomCode, STUDENT_PAGE, drainStudents, replayMode, setControlLostHandler } from './sync';
import { getRoom, newRoom as apiNewRoom, endRoom as apiEndRoom, takeControl, getControl, getKey } from './api';
import { unsealTeacher } from './sync';
import { Figure } from './figs';
import { QuizBar } from './QuizBar';
import { listQuizzes } from './api';

interface Rec { sid: string; name: string; cls: string; joinedAt: number; lastSeen: number; answers: Record<string, { val: string; ts: number }> }
type Phase = 'idle' | 'open' | 'closed' | 'revealed';
interface Sess {
    code: string; root: string; bus: Bus | null; priv: any; pub: any;
    qi: number; phase: Phase; deadline: number | null; duration: number;
    roster: Record<string, Rec>; overrides: Record<string, Record<string, 0 | 1>>;
    edits: Record<string, { text?: string; options?: string[]; answer?: string }>;
    deadlines: Record<string, number>;
    ann: { text: string; tone: string } | null;
    // the teacher's own tap on a choice: local to this screen, never sent to students,
    // never used for scoring. Absent until he picks, so nothing is marked on open.
    picks: Record<string, string>;
    helps: Record<string, number>;
    seq: number;
}


interface Stroke { tool: 'pen' | 'arrow'; color: string; pts: { x: number; y: number }[] }

// one stroke on the teacher's own overlay: a freehand line, or an arrow from the first
// point to the last. Drawn in page coordinates so it stays over the question when the
// viewer scrolls.
function paintStroke(ctx: CanvasRenderingContext2D, st: Stroke) {
    const pts = st.pts;
    if (!pts.length) return;
    ctx.strokeStyle = st.color;
    ctx.fillStyle = st.color;
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (st.tool === 'pen') {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        if (pts.length === 1) ctx.lineTo(pts[0].x + 0.1, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        return;
    }
    const a = pts[0];
    const b = pts[pts.length - 1];
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const head = Math.max(11, Math.min(26, len * 0.38));
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - head * Math.cos(ang - 0.42), b.y - head * Math.sin(ang - 0.42));
    ctx.lineTo(b.x - head * Math.cos(ang + 0.42), b.y - head * Math.sin(ang + 0.42));
    ctx.closePath();
    ctx.fill();
}

export function Teacher() {
    const [tick, setTick] = useState(0);
    const [link, setLink] = useState<'starting' | 'live' | 'retry' | 'poll'>('starting');
    const [controller, setController] = useState(true);
    const [isAdmin, setIsAdmin] = useState(false);
    useEffect(() => { setControlLostHandler(() => setController(false)); return () => setControlLostHandler(null); }, []);
    // who is in control can change from another device, so check it directly and often
    useEffect(() => {
        const t = setInterval(() => { void getControl().then((r) => { if (r.ok && typeof r.data.controller === 'boolean') setController(r.data.controller); }); }, 4000);
        return () => clearInterval(t);
    }, []);
    const [detail, setDetail] = useState<string | null>(null);
    const [editing, setEditing] = useState(false);
    const [editText, setEditText] = useState('');
    const [editOpts, setEditOpts] = useState<string[]>([]);
    const [editAnswer, setEditAnswer] = useState('');
    const [durInput, setDurInput] = useState('1');
    const [durUnit, setDurUnit] = useState<'s' | 'm'>('m');
    const [annInput, setAnnInput] = useState('');
    const [penOn, setPenOn] = useState(false);
    const [penTool, setPenTool] = useState<'pen' | 'arrow'>('pen');
    const [penColor, setPenColor] = useState('#e0192c');
    const [penTick, setPenTick] = useState(0);
    const pageRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokes = useRef<Stroke[]>([]);
    const drawing = useRef<Stroke | null>(null);
    const S = useRef<Sess | null>(null);
    const handlerRef = useRef<(o: any) => void>(() => {});
    const bump = useCallback(() => setTick((t) => t + 1), []);
    const durTouched = useRef(false);

    // ---- the teacher's pen: local to this screen, never published ----
    const redraw = useCallback(() => {
        const cv = canvasRef.current;
        if (!cv) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = Math.max(1, Math.round(cv.clientWidth * dpr));
        const h = Math.max(1, Math.round(cv.clientHeight * dpr));
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
        const ctx = cv.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cv.clientWidth, cv.clientHeight);
        for (const st of strokes.current) paintStroke(ctx, st);
        if (drawing.current) paintStroke(ctx, drawing.current);
    }, []);

    useEffect(() => { redraw(); }, [redraw, penTick, penOn]);

    useEffect(() => {
        const el = pageRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(() => redraw());
        ro.observe(el);
        return () => ro.disconnect();
    }, [redraw]);

    const canvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const r = e.currentTarget.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const penDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!penOn) return;
        e.preventDefault();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        const p = canvasPoint(e);
        drawing.current = { tool: penTool, color: penColor, pts: [p, p] };
        redraw();
    };
    const penMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const st = drawing.current;
        if (!penOn || !st) return;
        e.preventDefault();
        const p = canvasPoint(e);
        if (st.tool === 'pen') st.pts.push(p); else st.pts[1] = p;
        redraw();
    };
    const penUp = () => {
        const st = drawing.current;
        if (!st) return;
        drawing.current = null;
        if (st.tool === 'arrow' || st.pts.length > 1) strokes.current.push(st);
        redraw();
    };
    const clearInk = () => { strokes.current = []; drawing.current = null; redraw(); };
    const undoInk = () => { strokes.current.pop(); redraw(); };

    const [stored, setStored, savedState] = useLocalState<any>('g3sci-teacher-v2', null);
    const setStoredRef = useRef(setStored);
    setStoredRef.current = setStored;
    const feedRef = useRef<Bus | null>(null);
    const booted = useRef(false);
    const [ready, setReady] = useState(false);
    const [quizId, setQuizId] = useState('bank');
    const lastRosterSig = useRef('');

    const persist = useCallback(() => {
        const s = S.current; if (!s) return;
        const snap = () => ({
            savedAt: Date.now(),
            code: s.code, priv: s.priv, pub: s.pub, qi: s.qi, phase: s.phase, deadline: s.deadline, duration: s.duration,
            roster: s.roster, overrides: s.overrides, edits: s.edits, deadlines: s.deadlines, ann: s.ann, picks: s.picks, helps: s.helps, seq: s.seq,
        });
        let body = JSON.stringify(snap());
        if (body.length > 14000) {
            const slim: Record<string, Rec> = {};
            for (const r of Object.values(s.roster)) {
                const answers: Record<string, { val: string; ts: number }> = {};
                for (const k of Object.keys(r.answers).slice(-6)) answers[k] = { val: r.answers[k].val.slice(0, 24), ts: r.answers[k].ts };
                slim[r.sid] = { ...r, answers };
            }
            s.roster = slim;
            body = JSON.stringify(snap());
        }
        try { setStoredRef.current(JSON.parse(body)); } catch { /* storage full: keep going in memory */ }
    }, []);

    const send = useCallback(async (kind: string, body: any) => {
        const s = S.current; if (!s || !s.bus) return;
        s.seq += 1;
        const obj: any = { k: 'T', seq: s.seq, ts: Date.now(), kind, body };
        obj.sig = await signEvent(s.priv, obj);
        obj.pub = s.pub;
        persist();
        const kept = kind === 'q' || kind === 'ann';
        s.bus.pub(kept ? 'state' : 'ev', obj, kept);
    }, [persist]);

    const eff = useCallback((qi: number): Question => {
        const s = S.current!;
        const base = ALL[qi].q;
        const e = s.edits[base.id];
        if (!e) return base;
        return { ...base, text: e.text ?? base.text, options: e.options ?? base.options, answer: e.answer ?? base.answer };
    }, []);

    const qPayload = useCallback((qi: number): any => {
        const s = S.current!;
        const slot = ALL[qi];
        const q = eff(qi);
        const out: any = {
            kind: 'q', qi, phase: s.phase, deadline: s.deadline,
            start: s.deadline ? s.deadline - (s.duration || 60) * 1000 : null, teacherNow: Date.now(),
            lesson: slot.lessonTitle, unit: slot.unit, emoji: slot.emoji, n: slot.qIndex + 1, total: slot.total,
            text: q.text, type: q.type, options: optionsFor(q), page: q.page, fig: q.fig || null,
        };
        if (s.phase === 'revealed') out.answer = q.answer;
        return out;
    }, [eff]);

    const pushQ = useCallback(async () => { const s = S.current!; await send('q', qPayload(s.qi)); }, [send, qPayload]);

    const scoreOf = useCallback((r: Rec): number => {
        const s = S.current!;
        let n = 0;
        for (const slot of ALL) {
            const a = r.answers[slot.q.id];
            if (!a) continue;
            const ov = s.overrides[slot.q.id]?.[r.sid];
            const ok = ov !== undefined ? ov === 1 : isCorrect(eff(slot.qi), a.val);
            if (ok) n++;
        }
        return n;
    }, [eff]);

    const gradeOne = useCallback((qi: number, r: Rec): 0 | 1 | null => {
        const s = S.current!;
        const q = eff(qi);
        const a = r.answers[q.id];
        if (!a) return null;
        const ov = s.overrides[q.id]?.[r.sid];
        if (ov !== undefined) return ov;
        return isCorrect(q, a.val) ? 1 : 0;
    }, [eff]);

    // Wait for the viewer's saved state. Booting before it arrives threw the session away
    // and made a new room on every refresh.
    useEffect(() => { if (savedState.ready) setReady(true); }, [savedState.ready]);
    // if the viewer never reports a saved state (storage unavailable), still open the console
    useEffect(() => { const t = setTimeout(() => setReady(true), 6000); return () => clearTimeout(t); }, []);

    useEffect(() => {
        if (!ready || booted.current) return;
        booted.current = true;
        (async () => {
            const prev = stored || {};
            const room = await getRoom();
            if (!room.ok) { setLink('retry'); return; }
            // the competition this room runs: one of his Excel files, or the built-in bank
            if (room.data.quizId) {
                const qs = await listQuizzes();
                const found = qs.ok && qs.data && Array.isArray(qs.data.items)
                    ? qs.data.items.find((x: any) => x.id === room.data.quizId) : null;
                if (found && found.lessons && found.lessons.length) {
                    setLessons(found.lessons);
                    setQuizId(found.id);
                }
            }
            // the answers come from the server, never from this page's own code;
            // questions from his own file already carry theirs
            const k = await getKey();
            if (k.ok && k.data && k.data.key) {
                for (const slot of ALL) {
                    const v = k.data.key[slot.q.id];
                    if (v !== undefined && v !== null) slot.q.answer = String(v);
                }
            }
            const mail = String(room.data.email || '').toLowerCase();
            setIsAdmin(mail === 'abdallaamer101@gmail.com' || mail === 'admin@admin.com');
            const code = String(room.data.code || '');
            const root = await roomRoot(code);
            const key = await keyFor(code, root);
            // where the class actually is, so a second computer joins mid-lesson
            if (room.data.lastQ && room.data.lastQ.e) {
                const last: any = await unsealTeacher(key, room.data.lastQ.e);
                if (last && last.kind === 'q' && last.body) {
                    prev.qi = Number(last.body.qi ?? prev.qi ?? 0);
                    prev.phase = last.body.phase || prev.phase;
                    prev.deadline = last.body.deadline ?? null;
                }
            }
            const s: Sess = {
                code, root, bus: null, priv: room.data.priv, pub: room.data.pub,
                qi: prev.qi ?? 0, phase: prev.phase ?? 'idle', deadline: prev.deadline ?? null,
                duration: prev.duration ?? 60, roster: {}, overrides: prev.overrides ?? {},
                edits: prev.edits ?? {}, deadlines: prev.deadlines ?? {}, ann: prev.ann ?? null, picks: prev.picks ?? {}, helps: prev.helps ?? {}, seq: prev.seq ?? 0,
            };
            S.current = s;
            const d = s.duration || 60;
            setDurUnit(d % 60 === 0 && d >= 60 ? 'm' : 's');
            setDurInput(String(d % 60 === 0 && d >= 60 ? d / 60 : d));
            bump();
            // the class and its points come back from the server, so a refresh loses nothing
            await drainStudents((o) => { handlerRef.current(o); }, key);
            feedRef.current = joinBus(root, key, (o) => { handlerRef.current(o); }, setLink, setController);
            S.current.bus = feedRef.current;
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready]);

    useEffect(() => () => { feedRef.current?.close(); }, []);

    const onStudentEvent = useCallback(async (o: any) => {
        const s = S.current; if (!s || !o || o.k !== 'S') return;
        if (o.kind === 'join') {
            const sid = String(o.sid || '');
            if (!sid) return;
            const name = String(o.name || '').slice(0, 40);
            const cls = String(o.cls || '').slice(0, 4);
            // identity is the id the student's own browser keeps, never the name: two children
            // with the same name and class stay two separate rows.
            const prev = s.roster[sid];
            s.roster[sid] = {
                sid, name, cls, joinedAt: prev?.joinedAt ?? Date.now(), lastSeen: Date.now(), answers: prev?.answers ?? {},
            };
            persist(); bump();
            const r = s.roster[sid];
            const results: Record<string, 0 | 1> = {};
            for (const slot of ALL) {
                const g = gradeOne(slot.qi, r);
                if (g !== null) results[slot.qi] = g;
            }
            await send('you', { sid, answered: Object.keys(r.answers).length, score: scoreOf(r), results });
            // a student who reloads or comes back later gets the whole list straight away
            const list = Object.values(s.roster)
                .sort((a, b) => scoreOf(b) - scoreOf(a) || a.joinedAt - b.joinedAt)
                .map((x) => ({ sid: x.sid, name: x.name, pts: scoreOf(x) }));
            lastRosterSig.current = list.map((x) => x.sid + ':' + x.pts).join('|');
            await send('roster', { students: list });
            if (s.phase !== 'idle') await send('q', qPayload(s.qi));
            return;
        }
        if (o.kind === 'beat') {
            const sid = String(o.sid || '');
            if (!sid) return;
            const r = s.roster[sid];
            if (r) r.lastSeen = Date.now();
            else s.roster[sid] = { sid, name: String(o.name || 'طالب').slice(0, 40), cls: String(o.cls || '').slice(0, 4), joinedAt: Date.now(), lastSeen: Date.now(), answers: {} };
            persist(); bump();
            return;
        }
        if (o.kind === 'help') {
            // a student asked to drop one wrong choice. The key never leaves this screen, so the
            // teacher's console picks a wrong option and sends back only its position.
            const sid = String(o.sid || '');
            const qi = Number(o.qi);
            const slot = ALL[qi];
            if (!sid || !slot || !s.roster[sid]) return;
            const q = eff(qi);
            const opts = optionsFor(q);
            const wrong = opts.map((op, i) => (isCorrect(q, op) ? -1 : i)).filter((i) => i >= 0);
            if (!wrong.length) return;
            const drop = wrong[Math.floor(Math.random() * wrong.length)];
            s.helps[q.id] = (s.helps[q.id] || 0) + 1;
            persist(); bump();
            await send('help', { sid, qi, drop });
            return;
        }
        if (o.kind === 'ans') {
            const r = s.roster[String(o.sid || '')];
            if (!r) return;
            const qi = Number(o.qi);
            const slot = ALL[qi];
            if (!slot) return;
            if (!replayMode.on && (s.phase !== 'open' || qi !== s.qi)) return;
            // the deadline is the teacher's own clock; an answer that lands after it is not counted
            if (!replayMode.on && (!s.deadline || Date.now() > s.deadline)) return;
            r.answers[slot.q.id] = { val: String(o.val ?? '').slice(0, 200), ts: Number(o.ts) || Date.now() };
            r.lastSeen = Date.now();
            persist(); bump();
        }
    }, [gradeOne, persist, scoreOf, send, bump]);

    handlerRef.current = onStudentEvent;

    // the class sees the same list the teacher sees: name and points, highest first
    useEffect(() => {
        const t = setInterval(() => {
            const s = S.current; if (!s || !s.bus) return;
            const list = Object.values(s.roster)
                .sort((a, b) => scoreOf(b) - scoreOf(a) || a.joinedAt - b.joinedAt)
                .map((r) => ({ sid: r.sid, name: r.name, pts: scoreOf(r) }));
            const sig = list.map((r) => r.sid + ':' + r.pts).join('|');
            if (sig === lastRosterSig.current) return;
            lastRosterSig.current = sig;
            void send('roster', { students: list });
        }, 2000);
        return () => clearInterval(t);
    }, [send, scoreOf]);

    useEffect(() => {
        const t = setInterval(() => {
            const s = S.current; if (!s) return;
            if (s.phase === 'open' && s.deadline && Date.now() > s.deadline + 500) {
                s.phase = 'closed'; persist(); bump(); void send('q', qPayload(s.qi));
            } else bump();
        }, 500);
        return () => clearInterval(t);
    }, [bump, persist, qPayload, send]);

    // the teacher picks the unit himself: seconds for a quick check, minutes for a full question
    const secondsFrom = useCallback((raw: string, unit: 's' | 'm') => {
        const n = Math.round(Number(raw) || 1);
        return unit === 's' ? Math.min(3600, Math.max(5, n)) : Math.min(3600, Math.max(1, n) * 60);
    }, []);

    const applyDuration = useCallback(async (raw: string, unit: 's' | 'm') => {
        const s = S.current; if (!s) return;
        const secs = secondsFrom(raw, unit);
        s.duration = secs;
        if (s.phase === 'open' || s.phase === 'closed') {
            s.phase = 'open';
            s.deadline = Date.now() + secs * 1000;
            s.deadlines[ALL[s.qi].q.id] = s.deadline;
            persist(); bump();
            await pushQ();
        } else { persist(); bump(); }
    }, [secondsFrom, persist, bump, pushQ]);

    useEffect(() => {
        if (!durTouched.current) return;
        const t = setTimeout(() => { void applyDuration(durInput, durUnit); }, 700);
        return () => clearTimeout(t);
    }, [durInput, durUnit, applyDuration]);

    if (!S.current) return <p className="qz-small qz-muted">جارٍ تجهيز الغرفة…</p>;
    const s = S.current;
    const slot = ALL[s.qi];
    const q = eff(s.qi);
    const students = Object.values(s.roster);
    const answeredNow = students.filter((r) => r.answers[q.id]);
    const remaining = s.deadline ? s.deadline - Date.now() : 0;
    const opts = optionsFor(q);
    const sorted = [...students].sort((a, b) => scoreOf(b) - scoreOf(a) || a.joinedAt - b.joinedAt);
    const detailRec = detail ? s.roster[detail] : null;
    const pick = s.picks[q.id];
    const revealed = s.phase === 'revealed';
    const marksOn = revealed || !!pick;
    // a student's tick would give the key away, so marks wait for the current question only
    const gradeVisible = (qid: string) => qid !== q.id || marksOn;

    const openQuestion = async (qi: number) => {
        // every question starts unmarked, including one reached by going back
        if (qi !== s.qi) { s.picks = {}; clearInk(); }
        s.qi = qi; s.phase = 'open';
        const secs = secondsFrom(durInput, durUnit);
        s.duration = secs;
        s.deadline = Date.now() + secs * 1000;
        s.deadlines[ALL[qi].q.id] = s.deadline;
        s.ann = null;
        persist(); bump();
        await pushQ();
    };
    const closeNow = async () => { s.phase = 'closed'; persist(); bump(); await pushQ(); };
    const reveal = async () => { s.phase = 'revealed'; persist(); bump(); await pushQ(); };
    const step = async (d: number) => { const n = Math.min(ALL.length - 1, Math.max(0, s.qi + d)); await openQuestion(n); };
    const newRoom = async (overrideQuiz?: string) => {
        s.bus?.close();
        const r = await apiNewRoom(overrideQuiz ?? quizId);
        if (!r.ok) { setLink('retry'); return; }
        const code = String(r.data.code || '');
        const root = await roomRoot(code);
        const key = await keyFor(code, root);
        s.code = code;
        s.root = root;
        s.priv = r.data.priv; s.pub = r.data.pub;
        s.roster = {}; s.overrides = {}; s.deadlines = {}; s.edits = {}; s.picks = {}; s.helps = {};
        s.phase = 'idle'; s.deadline = null; s.ann = null; s.qi = 0; s.seq = 0;
        lastRosterSig.current = '';
        feedRef.current = joinBus(root, key, (o) => { handlerRef.current(o); }, setLink, setController);
        s.bus = feedRef.current;
        persist(); bump();
    };
    const announce = async (text: string, tone: string) => { s.ann = { text, tone }; persist(); bump(); await send('ann', { text, tone }); };
    const setOverride = async (qi: number, sid: string, ok: 0 | 1 | null) => {
        const id = ALL[qi].q.id;
        if (ok === null) { if (s.overrides[id]) delete s.overrides[id][sid]; }
        else { s.overrides[id] = s.overrides[id] || {}; s.overrides[id][sid] = ok; }
        persist(); bump();
        await send('ov', { qi, sid, ok });
    };
    // marks a choice on the teacher's screen only: no publish, no score, no change to the key
    const pickOption = (qid: string, val: string) => {
        if (s.phase === 'revealed') return;
        s.picks[qid] = val;
        persist(); bump();
    };
    const clearPick = (qid: string) => {
        delete s.picks[qid];
        persist(); bump();
    };
    const startEdit = () => { setEditText(q.text); setEditOpts(q.options.length ? [...q.options] : []); setEditAnswer(q.answer); setEditing(true); };
    const saveEdit = async () => {
        const next: any = { text: editText.trim() || q.text, answer: editAnswer };
        if (q.type === 'c') next.options = editOpts.map((x) => x.trim()).filter(Boolean);
        s.edits[q.id] = next;
        setEditing(false); persist(); bump();
        await pushQ();
    };

    return <div className="qz-page" ref={pageRef} dir="rtl">
        <canvas ref={canvasRef} className={penOn ? 'qz-canvas qz-canvas-on' : 'qz-canvas'}
            onPointerDown={penDown} onPointerMove={penMove} onPointerUp={penUp} onPointerCancel={penUp} />
        <TopStrip left="الصف الثالث · العلوم" />
        {!controller && <div className="qz-banner" dir="rtl">
            <span>هذه الشاشة مفتوحة على جهاز آخر. لو عايز تتحكم من هنا اضغط:</span>
            <button type="button" className="qz-btn qz-primary" onClick={() => { void takeControl().then((r) => { if (r.ok) setController(true); }); }}>التحكم من هنا</button>
        </div>}
        <div className="qz-penbar">
            <button type="button" className={penOn ? 'qz-btn qz-primary' : 'qz-btn'} aria-pressed={penOn}
                onClick={() => setPenOn((v) => !v)}>{penOn ? '✏️ القلم شغال — أوقفه' : '✏️ قلم للشرح'}</button>
            {penOn && <>
                <button type="button" className={penTool === 'pen' ? 'qz-mini qz-mini-on' : 'qz-mini'} onClick={() => setPenTool('pen')}>خط</button>
                <button type="button" className={penTool === 'arrow' ? 'qz-mini qz-mini-on' : 'qz-mini'} onClick={() => setPenTool('arrow')}>سهم</button>
                {[['#e0192c', 'أحمر'], ['#0f1848', 'أسود'], ['#1f6feb', 'أزرق']].map(([c, label]) =>
                    <button type="button" key={c} title={label} aria-label={label}
                        className={penColor === c ? 'qz-swatch qz-swatch-on' : 'qz-swatch'}
                        style={{ background: c }} onClick={() => setPenColor(c)} />)}
                <button type="button" className="qz-mini" onClick={undoInk}>تراجع</button>
                <button type="button" className="qz-mini" onClick={clearInk}>مسح الكل</button>
                <span className="qz-small qz-muted">القلم يرسم على الصفحة كلها وعندك وحدك. أوقفه للتمرير والضغط على الأزرار.</span>
            </>}
        </div>
        <div className="qz-app">
            <aside className="qz-rail" aria-label="الطلاب">
                <div className="qz-clock">
                    <svg viewBox="0 0 64 64" className="qz-ring" aria-hidden="true">
                        <circle cx="32" cy="32" r="27" className="qz-ring-bg" />
                        <circle cx="32" cy="32" r="27" className={s.phase === 'open' ? 'qz-ring-fg' : 'qz-ring-fg qz-ring-idle'}
                            strokeDasharray={`${Math.max(0, Math.min(1, remaining / ((s.duration || 60) * 1000))) * 169.6} 169.6`} />
                    </svg>
                    <span className="qz-ring-label">{s.phase === 'open' ? fmtClock(remaining) : s.phase === 'idle' ? '—' : 'انتهى'}</span>
                </div>
                <div className="qz-railhead"><h2>الطلاب</h2><span className="qz-count">{students.length}</span></div>
                <div className="qz-roster">
                    {sorted.length === 0 && <p className="qz-small qz-muted">لا أحد دخل بعد.</p>}
                    {sorted.map((r) => <button type="button" key={r.sid} className={detail === r.sid ? 'qz-row qz-row-on' : 'qz-row'}
                        onClick={() => setDetail(detail === r.sid ? null : r.sid)} title="اضغط لمراجعة إجابات الطالب">
                        <span className="qz-row-name">{r.name}</span>
                        <span className="qz-row-pts">{scoreOf(r)}</span>
                    </button>)}
                </div>
                {detailRec && <div className="qz-detail">
                    <div className="qz-railhead"><h3>{detailRec.name}</h3><button type="button" className="qz-mini" onClick={() => setDetail(null)}>إغلاق</button></div>
                    <p className="qz-small qz-muted">{scoreOf(detailRec)} نقطة</p>
                    <ul className="qz-detail-list">
                        {ALL.filter((x) => detailRec.answers[x.q.id]).map((x) => {
                            const a = detailRec.answers[x.q.id];
                            const g = gradeOne(x.qi, detailRec);
                            return <li key={x.q.id}>
                                <p className="qz-detail-q">{x.lessonTitle} · سؤال {x.qIndex + 1}</p>
                                <p className="qz-detail-a">{a.val || '—'}{g === null || !gradeVisible(x.q.id) ? null : <span className={g ? 'qz-tick qz-tick-ok' : 'qz-tick qz-tick-bad'}>{g ? ' ✓' : ' ✗'}</span>}</p>
                                <div className="qz-ov">
                                    <button type="button" className="qz-mini" onClick={() => { void setOverride(x.qi, detailRec.sid, 1); }}>صحّح</button>
                                    <button type="button" className="qz-mini" onClick={() => { void setOverride(x.qi, detailRec.sid, 0); }}>خطّئ</button>
                                    <button type="button" className="qz-mini" onClick={() => { void setOverride(x.qi, detailRec.sid, null); }}>تلقائي</button>
                                </div>
                            </li>;
                        })}
                    </ul>
                </div>}
            </aside>

            <main className="qz-main">
                <section className="qz-card qz-room">
                    <div>
                        <p className="qz-kicker">شاشة الأستاذ · {link === 'live' ? 'متصل' : 'جارٍ الاتصال'}</p>
                        <p className="qz-roomline">{students.length} طالبًا دخلوا</p>
                    </div>
                    <div className="qz-linkbox">
                        <label className="qz-small" htmlFor="slink">رابط الطلاب لهذه الجلسة — يفتح بلا رمز</label>
                        <input id="slink" readOnly value={(typeof location !== 'undefined' ? location.origin : '') + STUDENT_PAGE + '?r=' + s.code}
                            onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()} />
                    </div>
                    <div className="qz-room-actions">
                        {isAdmin && <a className="qz-admin-link" href="/admin.html" target="_blank" rel="noreferrer" title="إدارة حسابات المعلّمين">
                            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <path d="M12 3l7 3v5.5c0 4.4-3 8-7 9.5-4-1.5-7-5.1-7-9.5V6l7-3z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                                <path d="M9 12.2l2.1 2.1L15.4 10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                            <span>إدارة الحسابات</span>
                        </a>}
                        <button type="button" className="qz-btn" onClick={() => { void newRoom(); }}>مسابقة جديدة</button>
                        <button type="button" className="qz-btn qz-ghost" onClick={() => { void (async () => {
                            if (!window.confirm('تنتهي المسابقة وتُمسح أسماء الطلاب ونقاطهم. متأكد؟')) return;
                            await announce('انتهت المسابقة، شكرًا لكم.', 'end');
                            await apiEndRoom();
                            location.reload();
                        })(); }}>أنهِ المسابقة</button>
                    </div>
                </section>

                <QuizBar quizId={quizId} studentCount={() => Object.keys(S.current?.roster || {}).length}
                    onSwitch={async (id, lessons) => {
                        setLessons(lessons || bankLessons());
                        setQuizId(id);
                        await newRoom(id);
                        bump();
                    }} />

                <section className="qz-card">
                    <div className="qz-lessonbar">
                        <label className="qz-small" htmlFor="lesson">الدرس</label>
                        <select id="lesson" value={slot.lessonIndex} onChange={(e) => { void openQuestion(ALL.findIndex((x) => x.lessonIndex === Number(e.target.value))); }}>
                            {LESSONS.map((l, i) => <option key={l.id} value={i}>{l.emoji} {l.unit} - {l.title} ({l.questions.length})</option>)}
                        </select>
                        <span className="qz-chip">سؤال {slot.qIndex + 1} من {slot.total}</span>
                    </div>

                    <p className="qz-qtext">{q.text}</p>
                    <Figure name={q.fig} />
                    <div className="qz-answers">
                        <p className="qz-answers-label">{q.type === 'f' ? 'الكلمات التي يختار منها الطالب — لا كتابة عنده' : 'الاختيارات التي يختار منها الطالب'}</p>
                        <ul className="qz-options qz-pickable">
                            {opts.map((o, i) => {
                                const isTrue = isCorrect(q, o);
                                const chosen = pick === o;
                                let cls = 'qz-opt';
                                if (marksOn && isTrue) cls += ' qz-opt-true';
                                if (marksOn && chosen && !isTrue) cls += ' qz-opt-bad';
                                if (chosen) cls += ' qz-opt-chosen';
                                return <li key={i}>
                                    <button type="button" className={cls} aria-pressed={chosen} disabled={revealed}
                                        title={revealed ? 'الإجابة معروضة للطلاب بالفعل' : 'اضغط لتظهر النتيجة عندك فقط'}
                                        onClick={() => pickOption(q.id, o)}>
                                        <span className="qz-opt-letter">{['أ', 'ب', 'ج', 'د'][i] || i + 1}</span>
                                        <span>{o}</span>
                                        {marksOn && chosen && <span className={isTrue ? 'qz-mark' : 'qz-mark qz-mark-bad'}>{isTrue ? '✓ اخترت الصحيح' : '✗ اخترت هذا'}</span>}
                                        {marksOn && !chosen && isTrue && <span className="qz-mark">الإجابة الصحيحة</span>}
                                    </button>
                                </li>;
                            })}
                        </ul>
                        <div className="qz-pickrow">
                            <p className="qz-small qz-muted qz-pickhint">
                                {!marksOn
                                    ? 'الاختيارات كلها غير مميزة. اضغط على اختيارك ليظهر الصح والخطأ عندك وحدك — الطلاب لا يرون أي تمييز.'
                                    : revealed
                                        ? 'الإجابة معروضة للطلاب الآن، والتمييز عندك مطابق لها.'
                                        : 'التمييز ظاهر عندك فقط. الطلاب لا يرون الإجابة حتى تضغط «اعرض الإجابة».'}
                            </p>
                            {pick && !revealed && <button type="button" className="qz-mini" onClick={() => clearPick(q.id)}>إخفاء التمييز</button>}
                        </div>
                    </div>

                    <div className="qz-timerrow">
                        <label htmlFor="dur">مدة الإجابة</label>
                        <input id="dur" type="number" inputMode="numeric" min={durUnit === 's' ? 5 : 1} max={durUnit === 's' ? 3600 : 60} step={1} value={durInput}
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => { durTouched.current = true; setDurInput(e.target.value); }}
                            onBlur={() => { if (durTouched.current) void applyDuration(durInput, durUnit); }}
                            onKeyDown={(e) => { if (e.key === 'Enter') { durTouched.current = true; void applyDuration(durInput, durUnit); } }} />
                        <div className="qz-units" role="group" aria-label="وحدة الوقت">
                            <button type="button" className={durUnit === 's' ? 'qz-mini qz-mini-on' : 'qz-mini'}
                                aria-pressed={durUnit === 's'} onClick={() => { durTouched.current = true; setDurUnit('s'); }}>ثانية</button>
                            <button type="button" className={durUnit === 'm' ? 'qz-mini qz-mini-on' : 'qz-mini'}
                                aria-pressed={durUnit === 'm'} onClick={() => { durTouched.current = true; setDurUnit('m'); }}>دقيقة</button>
                        </div>
                        <span className="qz-small qz-muted">غيّر الرقم واختر ثانية أو دقيقة، والوقت يتغيّر معه.</span>
                    </div>

                    <div className="qz-btns">
                        {s.phase === 'idle'
                            ? <button type="button" className="qz-btn qz-primary" onClick={() => { void openQuestion(s.qi); }}>افتح السؤال وابدأ الوقت</button>
                            : <>
                                <button type="button" className="qz-btn qz-primary" onClick={() => { void openQuestion(s.qi); }}>أعد فتح الإجابة</button>
                                <button type="button" className="qz-btn" onClick={() => { void closeNow(); }}>أغلق الآن</button>
                                <button type="button" className="qz-btn qz-reveal" disabled={!pick}
                                    title={pick ? 'يعرض الإجابة على شاشات الطلاب' : 'اضغط على اختيار أولًا، ثم اعرض الإجابة على الطلاب'}
                                    onClick={() => { void reveal(); }}>اعرض الإجابة</button>
                                {!pick && <span className="qz-small qz-muted">للعرض على الطلاب: اضغط على اختيارك أولًا، ثم «اعرض الإجابة».</span>}
                            </>}
                        <button type="button" className="qz-btn" onClick={() => { void step(-1); }}>السابق</button>
                        <button type="button" className="qz-btn" onClick={() => { void step(1); }}>السؤال التالي</button>
                        <button type="button" className="qz-btn qz-ghost" onClick={startEdit}>تعديل السؤال</button>
                        <button type="button" className="qz-btn qz-ghost" onClick={() => { void announce('انتهى الدرس. استعد للدرس التالي.', 'lesson-end'); }}>أنهِ الدرس</button>
                    </div>

                    <div className="qz-announce">
                        <input value={annInput} onChange={(e) => setAnnInput(e.target.value)} placeholder="رسالة للطلاب (تظهر عندهم فورًا)" />
                        <button type="button" className="qz-btn" onClick={() => { if (annInput.trim()) { void announce(annInput.trim(), 'note'); setAnnInput(''); } }}>أرسل</button>
                    </div>

                    {editing && <div className="qz-edit">
                        <label className="qz-small">نص السؤال</label>
                        <textarea value={editText} onChange={(e) => setEditText(e.target.value)} rows={3} />
                        {q.type === 'c' && <>
                            <label className="qz-small">الخيارات (اختر الصحيح)</label>
                            {editOpts.map((o, i) => <div key={i} className="qz-editopt">
                                <input value={o} onChange={(e) => { const n = [...editOpts]; n[i] = e.target.value; setEditOpts(n); }} />
                                <button type="button" className={editAnswer === o ? 'qz-mini qz-mini-on' : 'qz-mini'} onClick={() => setEditAnswer(o)}>صحيح</button>
                            </div>)}
                        </>}
                        {q.type === 'f' && <>
                            <label className="qz-small">الإجابة الصحيحة</label>
                            <input value={editAnswer} onChange={(e) => setEditAnswer(e.target.value)} />
                        </>}
                        <div className="qz-btns">
                            <button type="button" className="qz-btn qz-primary" onClick={() => { void saveEdit(); }}>احفظ وحدّث عند الطلاب</button>
                            <button type="button" className="qz-btn qz-ghost" onClick={() => setEditing(false)}>إلغاء</button>
                        </div>
                    </div>}

                    <p className="qz-small qz-muted qz-stats">أجاب هذا السؤال: {answeredNow.length} من {students.length}
                        {s.helps[q.id] ? ' · استخدم المساعدة: ' + s.helps[q.id] : ''}</p>
                </section>
            </main>
        </div>
    </div>;
}
