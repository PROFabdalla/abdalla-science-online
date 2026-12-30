import React, { useEffect, useState } from 'react';
import { FileCard } from './kit';
import { Teacher } from './Teacher';
import { TopStrip } from './TopStrip';
import { getToken, setToken, loginTeacher, clearToken, exchangeGoogle, googleStart } from './api';

// The teacher page now asks for his own account before it opens the console.
function Gate() {
    const [token, setTok] = useState(getToken());
    const [mode] = useState<'login'>('login');
    const [email, setEmail] = useState('');
    const [pw, setPw] = useState('');
    const [err, setErr] = useState('');
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        const code = new URLSearchParams(location.search).get('g');
        if (!code) return;
        void exchangeGoogle(code).then((r) => {
            if (r.ok && r.data.token) {
                setToken(String(r.data.token));
                history.replaceState(null, '', location.pathname);
                setTok(String(r.data.token));
            } else {
                setErr('تعذر إكمال الدخول. جرّب تاني.');
            }
        });
    }, []);

    if (token) return <>
        <Teacher />
        <button type="button" className="qz-signout" onClick={() => { clearToken(); location.reload(); }}>خروج</button>
    </>;

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (busy) return;
        setErr('');
        setBusy(true);
        const r = await loginTeacher(email.trim(), pw);
        setBusy(false);
        if (!r.ok) { setErr(String(r.data.error || 'تعذر الدخول')); return; }
        setToken(String(r.data.token || ''));
        setTok(String(r.data.token || ''));
    };

    return <div className="qz-page qz-login" dir="rtl">
        <TopStrip />
        <form className="qz-login-card" onSubmit={submit}>
            <h1 className="qz-login-title">شاشة المدرّس</h1>
            <p className="qz-login-sub">ادخل بحساب Google بتاعك — أو بحساب قديم بكلمة مرور</p>
            <button type="button" className="qz-btn qz-google" onClick={() => googleStart()}>
                الدخول بحساب Google
            </button>
            <p className="qz-login-or">أو بكلمة مرور</p>
            <label className="qz-login-label">البريد الإلكتروني</label>
            <input className="qz-login-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} dir="ltr" autoComplete="username" required />
            <label className="qz-login-label">كلمة المرور</label>
            <input className="qz-login-input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} dir="ltr" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={8} />

            {err && <p className="qz-login-err">{err}</p>}
            <button className="qz-btn qz-primary qz-login-go" type="submit" disabled={busy}>
                {busy ? '…' : mode === 'login' ? 'دخول' : 'إنشاء الحساب'}
            </button>
            <p className="qz-login-note">أول مرة؟ اضغط «الدخول بحساب Google» — الحساب بيتعمل لوحده.</p>
        </form>
    </div>;
}

export function App() {
    return <FileCard><Gate /></FileCard>;
}
