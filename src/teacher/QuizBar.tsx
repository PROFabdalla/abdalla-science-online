import React, { useEffect, useRef, useState } from 'react';
import { listQuizzes, saveQuiz, deleteQuiz } from './api';
import { templateFile, readQuizFile, ParsedQuiz } from './quizio';
import type { Lesson } from './logic';

export interface QuizItem { id: string; name: string; source: string; createdAt: number; lessons: Lesson[] }

const countQ = (ls: Lesson[]) => ls.reduce((a, l) => a + (l.questions?.length || 0), 0);

export function QuizBar({ quizId, studentCount, onSwitch }: {
    quizId: string;
    studentCount: () => number;
    onSwitch: (id: string, lessons: Lesson[] | null) => Promise<void>;
}) {
    const [items, setItems] = useState<QuizItem[]>([]);
    const [errors, setErrors] = useState<string[]>([]);
    const [warnings, setWarnings] = useState<string[]>([]);
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const fileRef = useRef<HTMLInputElement>(null);

    const load = async () => {
        const r = await listQuizzes();
        if (r.ok && r.data && Array.isArray(r.data.items)) setItems(r.data.items);
    };
    useEffect(() => { void load(); }, []);

    const current = items.find((x) => x.id === quizId);
    const shownLessons = current ? current.lessons : null;

    const switchTo = async (id: string, lessons: Lesson[] | null) => {
        if (id === quizId) return;
        const n = studentCount();
        if (n > 0) {
            const ok = window.confirm(`الطلاب اللي في الجلسة (${n}) هيتشالوا، وهتفتح جلسة جديدة برابط جديد للمسابقة «${id === 'bank' ? 'البنك الأساسي' : (items.find((x) => x.id === id)?.name || '')}». نكمل؟`);
            if (!ok) return;
        }
        setBusy(true);
        setErrors([]); setWarnings([]);
        try { await onSwitch(id, lessons); } finally { setBusy(false); }
    };

    const download = () => {
        const bytes = templateFile();
        const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'قالب-أسئلة-المسابقة.xlsx';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        setNote('اتنزّل القالب — املأه في Excel وارفعه هنا.');
    };

    const upload = async (file: File) => {
        setErrors([]); setWarnings([]); setNote('بقرا الملف…');
        const parsed: ParsedQuiz = await readQuizFile(file);
        setWarnings(parsed.warnings);
        if (parsed.errors.length) {
            setErrors(parsed.errors.slice(0, 12));
            setNote('');
            return;
        }
        const name = file.name.replace(/\.xlsx$/i, '').slice(0, 60) || 'مسابقة من Excel';
        setNote('بحفظ المسابقة…');
        const r = await saveQuiz(name, parsed.lessons);
        if (!r.ok) {
            setErrors([String((r.data && r.data.error) || 'مش قادر أحفظ المسابقة. جرّب تاني.')]);
            setNote('');
            return;
        }
        await load();
        await switchTo(String(r.data.id), parsed.lessons);
        setNote(`اتحفظت «${name}» — ${parsed.lessons.length} درس و${parsed.total} سؤال، والجلسة الجديدة جاهزة.`);
    };

    const remove = async () => {
        if (!current) return;
        if (!window.confirm(`حذف المسابقة «${current.name}» نهائيًا؟ الملف نفسه على جهازك مش هيتأثر.`)) return;
        const r = await deleteQuiz(current.id);
        if (!r.ok) { setErrors(['مش قادر أحذف المسابقة. جرّب تاني.']); return; }
        await load();
        await switchTo('bank', null);
        setNote('اتحذفت المسابقة.');
    };

    return <section className="qz-card qz-quizbar">
        <div className="qz-quizhead">
            <label className="qz-kicker" htmlFor="quizpick">المسابقة</label>
            <select id="quizpick" value={quizId} disabled={busy}
                onChange={(e) => {
                    const id = e.target.value;
                    const it = items.find((x) => x.id === id);
                    void switchTo(id, it ? it.lessons : null);
                }}>
                <option value="bank">البنك الأساسي (الأسئلة المدمجة)</option>
                {items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <span className="qz-chip">
                {shownLessons ? `${shownLessons.length} درس · ${countQ(shownLessons)} سؤال` : 'البنك الأساسي'}
            </span>
        </div>
        <div className="qz-quizactions">
            <button type="button" className="qz-btn" onClick={download}>⬇ تنزيل قالب Excel</button>
            <button type="button" className="qz-btn qz-primary" disabled={busy} onClick={() => fileRef.current?.click()}>
                ⬆ رفع ملف أسئلة (Excel)
            </button>
            <input ref={fileRef} type="file" accept=".xlsx" hidden
                onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) void upload(f); e.target.value = ''; }} />
            {current && <button type="button" className="qz-btn qz-ghost" disabled={busy} onClick={() => void remove()}>حذف المسابقة</button>}
        </div>
        {note && <p className="qz-small qz-quiznote">{note}</p>}
        {!!warnings.length && <ul className="qz-quizwarn">{warnings.slice(0, 6).map((w, i) => <li key={i}>{w}</li>)}</ul>}
        {!!errors.length && <div className="qz-quizerr">
            <p className="qz-small"><b>الملف ما اتحفظش. صلّح المشاكل دي وارفعه تاني:</b></p>
            <ul>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>}
    </section>;
}
