// Transport to the quiz server. Payloads stay sealed with the room key, so the server
// only ever stores ciphertext; what changed is that the ciphertext now sits in a durable
// log instead of a public relay, and the room is tied to the teacher's account.
import { getToken } from './api';

export const STUDENT_PAGE = '/student';
export const replayMode = { on: false };
// told the moment the server says another device is in control, so the console can say so
let controlLost: (() => void) | null = null;
export function setControlLostHandler(f: (() => void) | null) { controlLost = f; }
let SINCE = 0;

export function newRoomCode(): string {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    let out = '';
    for (let i = 0; i < 8; i++) out += abc[bytes[i] % abc.length];
    return out;
}
export function normalizeCode(raw: string): string {
    return (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}
const te = new TextEncoder();
const td = new TextDecoder();

export function toB64(buf: ArrayBuffer | Uint8Array): string {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...Array.from(bytes.subarray(i, i + 0x8000)));
    return btoa(s);
}
export function fromB64(s: string): Uint8Array {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
export async function roomRoot(code: string): Promise<string> {
    const d = await crypto.subtle.digest('SHA-256', te.encode('g3sci|channel|' + code));
    return 'g3sci_' + toB64(d).replace(/[+/=]/g, '').slice(0, 20).toLowerCase();
}
export async function keyFor(code: string, root: string): Promise<CryptoKey> {
    const d = await crypto.subtle.digest('SHA-256', te.encode('g3sci|key|' + code + '|' + root));
    return crypto.subtle.importKey('raw', d, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function seal(key: CryptoKey, obj: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
    return JSON.stringify({ n: toB64(iv), c: toB64(ct) });
}
export async function unsealTeacher(key: CryptoKey, body: string): Promise<any | null> {
    try {
        const env = JSON.parse(body);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.n) }, key, fromB64(env.c));
        return JSON.parse(td.decode(pt));
    } catch { return null; }
}

export interface TeacherKey { priv: any; pub: { x: string; y: string } }
export async function newTeacherKey(): Promise<TeacherKey> {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk: any = await crypto.subtle.exportKey('jwk', kp.privateKey);
    return { priv: jwk, pub: { x: jwk.x, y: jwk.y } };
}
export async function signEvent(priv: any, payload: unknown): Promise<string> {
    const k = await crypto.subtle.importKey('jwk', priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, te.encode(JSON.stringify(payload)));
    return toB64(sig);
}
export async function verifyEvent(pub: { x: string; y: string }, payload: unknown, sig: string): Promise<boolean> {
    try {
        const k = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y, ext: true },
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, fromB64(sig), te.encode(JSON.stringify(payload)));
    } catch { return false; }
}
export function fingerprint(pub: { x: string; y: string }): string {
    const raw = (pub.x + pub.y).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    return raw.slice(0, 4) + '-' + raw.slice(4, 8);
}

export interface Bus { pub: (channel: 'state' | 'ev', obj: unknown, retain?: boolean) => void; close: () => void }

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function publish(key: CryptoKey, obj: unknown, retain: boolean) {
    try {
        const e = await seal(key, obj);
        const r = await fetch('/api/pub', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + getToken() },
            body: JSON.stringify({ e, retain }),
            cache: 'no-store',
        });
        if (r.status === 409) { controlLost?.(); return; }
        if (!r.ok) throw new Error('pub ' + r.status);
    } catch { /* the next state push carries the same information */ }
}

// Replay everything the class has done since the room opened, so a refreshed console
// rebuilds the roster and the points it had before instead of starting empty.
export async function drainStudents(onObj: (o: any) => void, key: CryptoKey): Promise<number> {
    replayMode.on = true;
    SINCE = 0;
    try {
        for (let i = 0; i < 80; i++) {
            const r = await fetch('/api/feed?since=' + SINCE + '&drain=1', {
                headers: { authorization: 'Bearer ' + getToken() }, cache: 'no-store',
            });
            if (!r.ok) break;
            const j = await r.json();
            const msgs: any[] = j.messages || [];
            for (const m of msgs) {
                SINCE = Number(m.seq);
                const o = await unsealTeacher(key, m.e);
                if (o) onObj(o);
            }
            if (!msgs.length || !j.more) break;
        }
    } finally { replayMode.on = false; }
    return SINCE;
}

export function joinBus(root: string, key: CryptoKey, onObj: (o: any) => void, onStatus: (s: 'live' | 'retry') => void, onControl?: (ok: boolean) => void): Bus {
    let stopped = false;
    const loop = async () => {
        while (!stopped) {
            try {
                const r = await fetch('/api/feed?since=' + SINCE, {
                    headers: { authorization: 'Bearer ' + getToken() }, cache: 'no-store',
                });
                if (r.status === 401) { onStatus('retry'); await sleep(4000); continue; }
                if (!r.ok) throw new Error('feed ' + r.status);
                const j = await r.json();
                if (onControl && typeof j.controller === 'boolean') onControl(j.controller);
                const msgs: any[] = j.messages || [];
                for (const m of msgs) {
                    SINCE = Number(m.seq);
                    const o = await unsealTeacher(key, m.e);
                    if (o) onObj(o);
                }
                onStatus('live');
                if (j.more) continue;
            } catch {
                onStatus('retry');
                await sleep(2500);
            }
        }
    };
    // a quick first call confirms the connection, so the page does not sit on
    // "connecting" while the first long poll waits for news
    void (async () => {
        try {
            const r = await fetch('/api/feed?since=' + SINCE + '&drain=1', { headers: { authorization: 'Bearer ' + getToken() } });
            if (r.ok) onStatus('live');
        } catch { /* the loop reports it */ }
    })();
    void loop();
    return {
        pub: (_channel, obj, retain) => { void publish(key, obj, !!retain); },
        close: () => { stopped = true; },
    };
}
