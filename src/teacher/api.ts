// Transport to the quiz server. The console used to be its own server in a tab;
// now the room, the roster and the answers live on the server, so a refresh or a
// second device picks up exactly where the class was.
const TOKEN_KEY = 'g3t-token-v1';
export function getToken(): string {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setToken(t: string) {
    try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}
export function clearToken() { setToken(''); }

async function call(path: string, opts: { method?: string; body?: any; auth?: boolean } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const token = getToken();
    if (opts.auth !== false && token) headers.authorization = 'Bearer ' + token;
    const r = await fetch('/api' + path, {
        method: opts.method || 'POST',
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        cache: 'no-store',
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data } as { status: number; ok: boolean; data: any };
}

export const registerTeacher = (email: string, password: string) => call('/register', { body: { email, password } });
export const loginTeacher = (email: string, password: string) => call('/login', { body: { email, password } });
export const logoutTeacher = () => call('/logout', {});
export const getRoom = () => call('/room', { method: 'GET' });
export const newRoom = (quizId?: string | null) => call('/room/new', { body: { quizId: quizId || null } });
export const endRoom = () => call('/room/end', {});
export const takeControl = () => call('/takeover', {});
export const getControl = () => call('/control', { method: 'GET' });
export const getKey = () => call('/key', { method: 'GET' });
export const exchangeGoogle = (code: string) => call('/auth/exchange', { body: { code }, auth: false });
export const googleStart = () => { location.href = '/api/auth/google'; };

// the teacher's own competitions, uploaded from an Excel file
export const listQuizzes = () => call('/quizzes', { method: 'GET' });
export const saveQuiz = (name: string, lessons: any[]) => call('/quizzes', { body: { name, lessons } });
export const deleteQuiz = (id: string) => call('/quizzes/delete', { body: { id } });
