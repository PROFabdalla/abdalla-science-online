// A small, dependency-free reader and writer for .xlsx workbooks.
//
// The console needs three things: hand the teacher a template he can open in Excel,
// read back the file he fills in, and do both without shipping a 400 KB spreadsheet
// library to every phone that opens the page. An .xlsx file is a zip of XML, so this
// writes one with stored entries and reads one with DecompressionStream, which every
// current browser has.

export type Cell = string | number | null;

export interface SheetSpec {
    name: string;
    rows: Cell[][];
    colWidths?: number[];
    headerRows?: number;
}

/* ---------------- zip (store only) ---------------- */

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(bytes: Uint8Array): number {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
    const enc = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const f of files) {
        const name = enc.encode(f.name);
        const crc = crc32(f.data);
        const local = new Uint8Array(30 + name.length);
        const dv = new DataView(local.buffer);
        dv.setUint32(0, 0x04034b50, true);
        dv.setUint16(4, 20, true);          // version needed
        dv.setUint16(6, 0, true);           // flags
        dv.setUint16(8, 0, true);           // method: store
        dv.setUint16(10, 0, true);          // time
        dv.setUint16(12, 0x21, true);       // date (1980-01-01)
        dv.setUint32(14, crc, true);
        dv.setUint32(18, f.data.length, true);
        dv.setUint32(22, f.data.length, true);
        dv.setUint16(26, name.length, true);
        dv.setUint16(28, 0, true);
        local.set(name, 30);
        chunks.push(local, f.data);
        const cen = new Uint8Array(46 + name.length);
        const cv = new DataView(cen.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0, true);
        cv.setUint16(10, 0, true);
        cv.setUint16(12, 0, true);
        cv.setUint16(14, 0x21, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, f.data.length, true);
        cv.setUint32(24, f.data.length, true);
        cv.setUint16(28, name.length, true);
        cv.setUint32(42, offset, true);
        cen.set(name, 46);
        central.push(cen);
        offset += local.length + f.data.length;
    }
    const centralSize = central.reduce((a, c) => a + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    const all = [...chunks, ...central, end];
    const total = all.reduce((a, c) => a + c.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of all) { out.set(c, p); p += c.length; }
    return out;
}

/* ---------------- writing ---------------- */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function colName(i: number): string {
    let s = '';
    let n = i;
    while (n >= 0) { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; }
    return s;
}

function sheetXml(spec: SheetSpec): string {
    const rows = spec.rows.map((row, r) => {
        const cells = row.map((val, c) => {
            if (val === null || val === undefined || val === '') return '';
            const ref = colName(c) + (r + 1);
            const style = spec.headerRows && r < spec.headerRows ? ' s="1"' : '';
            if (typeof val === 'number') return `<c r="${ref}"${style}><v>${val}</v></c>`;
            return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(String(val))}</t></is></c>`;
        }).join('');
        return `<row r="${r + 1}">${cells}</row>`;
    }).join('');
    const cols = spec.colWidths?.length
        ? `<cols>${spec.colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
        : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>${cols}<sheetData>${rows}</sheetData></worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F1848"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

export function writeXlsx(sheets: SheetSpec[]): Uint8Array {
    const enc = new TextEncoder();
    const sheetFiles = sheets.map((s, i) => ({
        name: `xl/worksheets/sheet${i + 1}.xml`,
        data: enc.encode(sheetXml(s)),
    }));
    const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
    const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
    const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
    return zipStore([
        { name: '[Content_Types].xml', data: enc.encode(types) },
        { name: '_rels/.rels', data: enc.encode(rels) },
        { name: 'xl/workbook.xml', data: enc.encode(workbook) },
        { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(wbRels) },
        { name: 'xl/styles.xml', data: enc.encode(STYLES) },
        ...sheetFiles,
    ]);
}

/* ---------------- reading ---------------- */

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
}

async function unzip(buf: ArrayBuffer): Promise<Map<string, Uint8Array>> {
    const bytes = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not_a_zip');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const out = new Map<string, Uint8Array>();
    const td = new TextDecoder();
    for (let i = 0; i < count; i++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;
        const method = dv.getUint16(p + 10, true);
        const compSize = dv.getUint32(p + 20, true);
        const nameLen = dv.getUint16(p + 28, true);
        const extraLen = dv.getUint16(p + 30, true);
        const commentLen = dv.getUint16(p + 32, true);
        const localOff = dv.getUint32(p + 42, true);
        const name = td.decode(bytes.subarray(p + 46, p + 46 + nameLen));
        const lNameLen = dv.getUint16(localOff + 26, true);
        const lExtraLen = dv.getUint16(localOff + 28, true);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const raw = bytes.subarray(dataStart, dataStart + compSize);
        if (name.startsWith('xl/')) {
            out.set(name, method === 0 ? raw : await inflateRaw(raw));
        }
        p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

function textOf(node: Element): string {
    const t = node.getElementsByTagName('t');
    if (t.length) return Array.from(t).map((x) => x.textContent || '').join('');
    return node.textContent || '';
}

function colIndex(ref: string): number {
    let n = 0;
    for (const ch of ref) {
        const c = ch.charCodeAt(0);
        if (c >= 65 && c <= 90) n = n * 26 + (c - 64);
        else break;
    }
    return Math.max(0, n - 1);
}

/** Reads the first sheet of an .xlsx file as rows of plain text. */
export async function readXlsx(buf: ArrayBuffer): Promise<string[][]> {
    const files = await unzip(buf);
    const parser = new DOMParser();
    const sheetKey = Array.from(files.keys()).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
    if (!sheetKey) throw new Error('no_sheet');
    const shared: string[] = [];
    const ss = files.get('xl/sharedStrings.xml');
    if (ss) {
        const doc = parser.parseFromString(new TextDecoder().decode(ss), 'application/xml');
        for (const si of Array.from(doc.getElementsByTagName('si'))) shared.push(textOf(si));
    }
    const doc = parser.parseFromString(new TextDecoder().decode(files.get(sheetKey)!), 'application/xml');
    const rows: string[][] = [];
    for (const row of Array.from(doc.getElementsByTagName('row'))) {
        const cells: string[] = [];
        for (const c of Array.from(row.getElementsByTagName('c'))) {
            const ref = c.getAttribute('r') || '';
            const idx = ref ? colIndex(ref) : cells.length;
            const type = c.getAttribute('t');
            let val = '';
            if (type === 's') {
                const v = c.getElementsByTagName('v')[0];
                val = v ? shared[Number(v.textContent)] ?? '' : '';
            } else if (type === 'inlineStr') {
                const is = c.getElementsByTagName('is')[0];
                val = is ? textOf(is) : '';
            } else {
                const v = c.getElementsByTagName('v')[0];
                val = v ? v.textContent || '' : '';
            }
            cells[idx] = val;
        }
        rows.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ''));
    }
    return rows;
}
