// Student transport. The student page used to subscribe to a public relay; it now reads
// the teacher's sealed messages from the quiz server, which also keeps the child's row
// and points, so a refresh walks straight back in.
export const replayMode = { on: false };
export let onRoomClosed: (() => void) | null = null;
export function setRoomClosedHandler(f: () => void) { onRoomClosed = f; }
let SCODE = '';
let SSID = '';
let SINCE = 0;

export function configureStudent(code: string, sid: string) { SCODE = code; SSID = sid; }

export async function registerStudent(o: { code: string; sid: string; name: string; cls: string }): Promise<boolean> {
    configureStudent(o.code, o.sid);
    try {
        const r = await fetch('/api/join', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(o), cache: 'no-store',
        });
        return r.ok;
    } catch { return false; }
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
async function unseal(key: CryptoKey, body: string): Promise<any | null> {
    try {
        const env = JSON.parse(body);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.n) }, key, fromB64(env.c));
        return JSON.parse(td.decode(pt));
    } catch { return null; }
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

async function publish(key: CryptoKey, obj: unknown) {
    try {
        const e = await seal(key, obj);
        await fetch('/api/pub', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ e, code: SCODE, sid: SSID }), cache: 'no-store',
        });
    } catch { /* the next beat carries the same information */ }
}

export function joinBus(root: string, key: CryptoKey, onObj: (o: any) => void, onStatus: (s: 'live' | 'retry') => void): Bus {
    let stopped = false;
    SINCE = 0;
    const loop = async () => {
        while (!stopped) {
            try {
                const r = await fetch('/api/feed?code=' + encodeURIComponent(SCODE) + '&sid=' + encodeURIComponent(SSID) + '&since=' + SINCE, { cache: 'no-store' });
                if (r.status === 404 || r.status === 410) { onRoomClosed?.(); await sleep(15000); continue; }
                if (!r.ok) throw new Error('feed ' + r.status);
                const j = await r.json();
                const msgs: any[] = j.messages || [];
                for (const m of msgs) {
                    SINCE = Number(m.seq);
                    const o = await unseal(key, m.e);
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
            const r = await fetch('/api/feed?since=' + SINCE + '&drain=1', { cache: 'no-store' });
            if (r.ok) onStatus('live');
        } catch { /* the loop reports it */ }
    })();
    void loop();
    return {
        pub: (_channel, obj) => { void publish(key, obj); },
        close: () => { stopped = true; },
    };
}
