import { LESSONS as BANK_LESSONS, Question, Lesson } from './questions';
import { BANKS } from './banks';
export type { Question, Lesson } from './questions';

// The lessons the console is running right now: the built-in bank until the teacher
// picks one of his own Excel competitions, which swaps them in place.
export let LESSONS: Lesson[] = BANK_LESSONS;

export interface Slot { qi: number; lessonIndex: number; qIndex: number; lessonTitle: string; unit: string; emoji: string; page: string; total: number; q: Question }
export const ALL: Slot[] = [];

function rebuild() {
    ALL.length = 0;
    LESSONS.forEach((lesson, lessonIndex) => {
        lesson.questions.forEach((q, qIndex) => {
            ALL.push({ qi: ALL.length, lessonIndex, qIndex, lessonTitle: lesson.title, unit: lesson.unit, emoji: lesson.emoji, page: lesson.page, total: lesson.questions.length, q });
        });
    });
}
rebuild();

/** Switches the console to another set of lessons (the built-in bank or an imported one). */
export function setLessons(next: Lesson[]) {
    LESSONS = next && next.length ? next : BANK_LESSONS;
    rebuild();
}
export function isBuiltInBank(): boolean { return LESSONS === BANK_LESSONS; }
export function bankLessons(): Lesson[] { return BANK_LESSONS; }
export const CLASSES = ['أ', 'ب', 'ج', 'د', 'ه', 'و', 'ز', 'ح'];
export const TOTAL_QUESTIONS = ALL.length;

export function norm(s: string): string {
    return (s || '')
        .replace(/[\u064B-\u0652\u0653-\u0655\u0640\u0670]/g, '')
        .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[^\u0621-\u064A0-9A-Za-z]/g, '')
        .toLowerCase();
}
export function isCorrect(q: Question, val: string): boolean {
    if (!val) return false;
    if (q.type === 'c') return norm(val) === norm(q.answer);
    const a = norm(q.answer), v = norm(val);
    if (!v) return false;
    if (a === v) return true;
    const strip = (x: string) => x.replace(/^ال/, '');
    return strip(a) === strip(v);
}
export function fmtClock(ms: number): string {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// The options a student picks from. Multiple-choice keeps the source's own four choices;
// a fill-in question gets its word bank, always with the exact source answer in it.
export function optionsFor(q: Question): string[] {
    if (q.options && q.options.length >= 2) return q.options;
    const bank = BANKS[q.id] || [];
    if (bank.includes(q.answer)) return bank;
    return [q.answer, ...bank.filter((o) => o !== q.answer).slice(0, 3)];
}
