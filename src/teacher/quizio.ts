// Reading a teacher's own Excel file into a competition.
//
// One row is one question. Rows that share the same lesson title and unit become one
// lesson, in the order they appear, so the file reads top to bottom like the lesson
// does. Every problem is reported with the Excel row number and in plain Arabic, so he
// can fix the file and upload it again instead of guessing what went wrong.
import { writeXlsx, readXlsx, Cell } from './xlsx';
import type { Lesson, Question } from './questions';

export const MAX_QUESTIONS = 500;
export const MAX_LESSONS = 40;
const MAX_TEXT = 1200;
const MAX_OPTION = 200;

export const COLUMNS = [
    'الدرس',
    'الوحدة',
    'الرمز',
    'السؤال',
    'نوع السؤال',
    'الاختيار أ',
    'الاختيار ب',
    'الاختيار ج',
    'الاختيار د',
    'الإجابة الصحيحة',
    'صورة',
];

const FIGURE_NAMES = ['chain', 'earth', 'fd', 'forest', 'recycle'];

const strip = (s: string) => (s || '').replace(/\s+/g, ' ').trim();
const norm = (s: string) => strip(s)
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase();

export interface ParsedQuiz { lessons: Lesson[]; errors: string[]; warnings: string[]; total: number }

function isBlank(row: string[]): boolean {
    return row.every((c) => !strip(c || ''));
}

function typeOf(raw: string): 'c' | 'f' | null {
    const t = norm(raw);
    if (!t) return 'c';
    if (t.includes('اكمال') || t.includes('فراغ') || t === 'f') return 'f';
    if (t.includes('اختيار') || t === 'c' || t.includes('متعدد')) return 'c';
    return null;
}

/** Turns the rows of an uploaded sheet into lessons, or into a list of what is wrong with it. */
export function parseQuiz(rows: string[][]): ParsedQuiz {
    const errors: string[] = [];
    const warnings: string[] = [];
    const lessons: Lesson[] = [];
    const byKey = new Map<string, Lesson>();
    let total = 0;

    let start = 0;
    while (start < rows.length && isBlank(rows[start])) start++;
    if (start >= rows.length) return { lessons: [], errors: ['الملف فاضي — مفيش أي صف فيه أسئلة.'], warnings, total: 0 };
    // a header row is optional: recognise it by its first cell
    if (norm(rows[start][0] || '') === norm('الدرس')) start++;

    for (let i = start; i < rows.length; i++) {
        const row = rows[i];
        if (!row || isBlank(row)) continue;
        const excelRow = i + 1;
        const lessonTitle = strip(row[0] || '');
        const unit = strip(row[1] || '');
        const emoji = strip(row[2] || '');
        const text = strip(row[3] || '');
        const rawType = strip(row[4] || '');
        const options = [strip(row[5] || ''), strip(row[6] || ''), strip(row[7] || ''), strip(row[8] || '')].filter(Boolean);
        const answerRaw = strip(row[9] || '');
        const figRaw = strip(row[10] || '');

        if (!lessonTitle) { errors.push(`الصف ${excelRow}: خانة «الدرس» فاضية.`); continue; }
        if (!text) { errors.push(`الصف ${excelRow}: خانة «السؤال» فاضية.`); continue; }
        if (text.length > MAX_TEXT) { errors.push(`الصف ${excelRow}: السؤال أطول من ${MAX_TEXT} حرف.`); continue; }
        const type = typeOf(rawType);
        if (!type) { errors.push(`الصف ${excelRow}: نوع السؤال «${rawType}» غير معروف — اكتب «اختيار من متعدد» أو «إكمال».`); continue; }
        if (options.length < 2) { errors.push(`الصف ${excelRow}: محتاج اختيارين على الأقل في الأعمدة من أ إلى د.`); continue; }
        if (options.some((o) => o.length > MAX_OPTION)) { errors.push(`الصف ${excelRow}: فيه اختيار أطول من ${MAX_OPTION} حرف.`); continue; }
        if (!answerRaw) { errors.push(`الصف ${excelRow}: خانة «الإجابة الصحيحة» فاضية.`); continue; }
        const answer = options.find((o) => norm(o) === norm(answerRaw));
        if (!answer) {
            errors.push(`الصف ${excelRow}: الإجابة «${answerRaw}» مش من ضمن الاختيارات (${options.join(' / ')}).`);
            continue;
        }
        let fig: string | undefined;
        if (figRaw) {
            if (FIGURE_NAMES.includes(figRaw)) fig = figRaw;
            else warnings.push(`الصف ${excelRow}: الصورة «${figRaw}» غير معروفة، فالسؤال هيتحفظ من غير صورة. المتاح: ${FIGURE_NAMES.join(' / ')}.`);
        }

        const key = norm(unit) + '|' + norm(lessonTitle);
        let lesson = byKey.get(key);
        if (!lesson) {
            if (lessons.length >= MAX_LESSONS) { errors.push(`عدد الدروس أكبر من ${MAX_LESSONS}.`); break; }
            lesson = { id: 'x' + lessons.length, unit, emoji: emoji || '📘', title: lessonTitle, page: '', questions: [] };
            byKey.set(key, lesson);
            lessons.push(lesson);
        }
        total++;
        if (total > MAX_QUESTIONS) { errors.push(`عدد الأسئلة أكبر من ${MAX_QUESTIONS} — قسّمها على أكتر من مسابقة.`); break; }
        const q: Question = { id: `x${lessons.indexOf(lesson)}q${lesson.questions.length}`, type, text, options, answer, page: '', ...(fig ? { fig } : {}) };
        lesson.questions.push(q);
    }

    if (!errors.length && total === 0) errors.push('الملف مفيهوش ولا سؤال — لازم صف واحد على الأقل فيه سؤال وإجابته.');
    return { lessons, errors, warnings, total };
}

/** The file the teacher downloads: one documented sheet plus a sheet of instructions. */
export function templateFile(): Uint8Array {
    const example: Cell[][] = [
        COLUMNS,
        ['المخلوقات الحية وحاجاتها', 'الوحدة الأولى', '🦊', 'ما أول شيء يحدث عندما ينمو الكتكوت؟', 'اختيار من متعدد', 'يفقس من البيضة', 'يطير', 'يسبح', 'ينام', 'يفقس من البيضة', ''],
        ['المخلوقات الحية وحاجاتها', 'الوحدة الأولى', '🦊', 'تحتاج المخلوقات الحية إلى ___ لكي تعيش.', 'إكمال', 'الغذاء', 'الماء', 'الضوء', 'الهواء', 'الغذاء', ''],
        ['النباتات وأجزاؤها', 'الوحدة الثانية', '🌿', 'أي جزء من النبات يمتص الماء من التربة؟', 'اختيار من متعدد', 'الجذور', 'الأوراق', 'الساق', 'الزهرة', 'الجذور', ''],
    ];
    const help: Cell[][] = [
        ['عمود', 'إيه اللي تكتبه فيه', 'مطلوب؟'],
        ['الدرس', 'اسم الدرس. كل الصفوف اللي بنفس الاسم بتتجمع في درس واحد.', 'مطلوب'],
        ['الوحدة', 'اسم الوحدة اللي الدرس تابع لها.', 'اختياري'],
        ['الرمز', 'إيموجي صغير بيظهر جنب اسم الدرس، مثال 🦊 أو 🌿.', 'اختياري'],
        ['السؤال', 'نص السؤال زي ما هيظهر للطلاب.', 'مطلوب'],
        ['نوع السؤال', 'اكتب «اختيار من متعدد» أو «إكمال». لو سبتها فاضية تتحسب اختيار من متعدد.', 'مطلوب'],
        ['الاختيار أ إلى د', 'الاختيارات اللي الطالب بيشوفها. لازم اختيارين على الأقل. في سؤال الإكمال دي الكلمات اللي الطالب يختار منها.', 'مطلوب'],
        ['الإجابة الصحيحة', 'اكتب الإجابة زي ما هي مكتوبة بالحرف في واحد من الاختيارات.', 'مطلوب'],
        ['صورة', 'اختياري: chain أو earth أو fd أو forest أو recycle، ولو سبتها فاضية السؤال يتحفظ من غير صورة.', 'اختياري'],
        [],
        ['قواعد سريعة', '', ''],
        ['١', 'كل صف = سؤال واحد. سيب صف فاضي بين الدروس لو تحب.', ''],
        ['٢', 'أقصى عدد ٥٠٠ سؤال و٤٠ درس في الملف الواحد.', ''],
        ['٣', 'لو فيه أي خطأ، الموقع هيقولك رقم الصف والمشكلة بالعربي، والملف كله ما يتحفظش لحد ما تصلحه.', ''],
        ['٤', 'الملف لازم يكون بصيغة xlsx (Excel).', ''],
    ];
    return writeXlsx([
        { name: 'الأسئلة', rows: example, headerRows: 1, colWidths: [26, 20, 8, 58, 18, 18, 18, 18, 18, 22, 12] },
        { name: 'تعليمات', rows: help, headerRows: 1, colWidths: [18, 74, 12] },
    ]);
}

export async function readQuizFile(file: File): Promise<ParsedQuiz> {
    if (!/\.xlsx$/i.test(file.name)) {
        return { lessons: [], errors: ['الملف لازم يكون بصيغة xlsx. لو عندك ملف xls قديم، افتحه في Excel واعمله حفظ باسم xlsx.'], warnings: [], total: 0 };
    }
    if (file.size > 4 * 1024 * 1024) {
        return { lessons: [], errors: ['الملف أكبر من ٤ ميجابايت — شيل الصور أو قسّمه.'], warnings: [], total: 0 };
    }
    try {
        const rows = await readXlsx(await file.arrayBuffer());
        return parseQuiz(rows);
    } catch {
        return { lessons: [], errors: ['مش قادر أقرا الملف. تأكد إنه ملف Excel سليم بصيغة xlsx.'], warnings: [], total: 0 };
    }
}
