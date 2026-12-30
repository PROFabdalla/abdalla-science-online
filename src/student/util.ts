export function norm(s: string): string {
    return (s || '')
        .replace(/[\u064B-\u0652\u0653-\u0655\u0640\u0670]/g, '')
        .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[^\u0621-\u064A0-9A-Za-z]/g, '')
        .toLowerCase();
}
export function fmtClock(ms: number): string {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
export function sameAnswer(answer: string, mine: string): boolean {
    const a = norm(answer), v = norm(mine);
    if (!a || !v) return false;
    const strip = (x: string) => x.replace(/^ال/, '');
    return a === v || strip(a) === strip(v);
}
