/**
 * SIP message parsing / serialization (RFC 3261 subset).
 *
 * - start line (request or response)
 * - headers: case-insensitive, compact forms expanded, folded lines unfolded, order kept
 * - comma-separated list headers (Via, Route, Contact...) split on `getAll`
 * - body sized by Content-Length (bytes); Content-Length recomputed on serialize
 */
import { randomBytes } from "node:crypto";

const COMPACT: Record<string, string> = {
    i: "call-id",
    f: "from",
    t: "to",
    v: "via",
    m: "contact",
    l: "content-length",
    c: "content-type",
    k: "supported",
    s: "subject",
    e: "content-encoding",
    o: "event",
    u: "allow-events",
    r: "refer-to",
};

const CANONICAL: Record<string, string> = {
    "call-id": "Call-ID",
    cseq: "CSeq",
    "www-authenticate": "WWW-Authenticate",
    "max-forwards": "Max-Forwards",
    "content-length": "Content-Length",
    "content-type": "Content-Type",
    "record-route": "Record-Route",
    "user-agent": "User-Agent",
    "proxy-authenticate": "Proxy-Authenticate",
    "proxy-authorization": "Proxy-Authorization",
    "allow-events": "Allow-Events",
    "refer-to": "Refer-To",
    "content-encoding": "Content-Encoding",
};

/** headers whose values may be comma-joined lists (RFC 3261 §7.3.1) */
const LIST_HEADERS = new Set([
    "via",
    "route",
    "record-route",
    "contact",
    "allow",
    "supported",
    "require",
    "proxy-require",
    "unsupported",
    "accept",
    "allow-events",
]);

/** Normalize a header name to its lowercase long form. */
export function headerKey(name: string): string {
    const lower = name.trim().toLowerCase();
    return COMPACT[lower] ?? lower;
}

/** Canonical spelling for output (Call-ID, CSeq, Via...). */
export function canonicalHeaderName(name: string): string {
    const key = headerKey(name);
    return CANONICAL[key] ?? key.replace(/(^|-)([a-z])/g, (_, d: string, c: string) => d + c.toUpperCase());
}

/** Split a header value on commas that are not inside quotes or <...>. */
export function splitList(value: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quoted = false;
    let angle = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (quoted) {
            cur += ch;
            if (ch === "\\" && i + 1 < value.length) cur += value[++i];
            else if (ch === '"') quoted = false;
            continue;
        }
        if (ch === '"') quoted = true;
        else if (ch === "<") angle++;
        else if (ch === ">") angle = Math.max(0, angle - 1);
        else if (ch === "," && angle === 0) {
            if (cur.trim()) out.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function assertNoNewline(s: string, what: string) {
    if (/[\r\n\0]/.test(s)) throw new Error(`${what} contains CR/LF/NUL`);
}

/** Ordered, case-insensitive header list. */
export class SipHeaders {
    private readonly list: Array<[name: string, value: string]> = [];

    constructor(init?: Iterable<[string, string]>) {
        if (init) for (const [n, v] of init) this.append(n, v);
    }

    append(name: string, value: string): this {
        assertNoNewline(name, "header name");
        assertNoNewline(value, `header ${name}`);
        this.list.push([canonicalHeaderName(name), value.trim()]);
        return this;
    }

    /** Replace every occurrence (keeps the position of the first one). */
    set(name: string, value: string): this {
        const key = headerKey(name);
        const idx = this.list.findIndex(([n]) => headerKey(n) === key);
        this.remove(name);
        if (idx < 0) return this.append(name, value);
        assertNoNewline(value, `header ${name}`);
        this.list.splice(idx, 0, [canonicalHeaderName(name), value.trim()]);
        return this;
    }

    remove(name: string): this {
        const key = headerKey(name);
        for (let i = this.list.length - 1; i >= 0; i--) if (headerKey(this.list[i][0]) === key) this.list.splice(i, 1);
        return this;
    }

    has(name: string): boolean {
        const key = headerKey(name);
        return this.list.some(([n]) => headerKey(n) === key);
    }

    /** First value (for list headers: the first element). */
    get(name: string): string | undefined {
        return this.getAll(name)[0];
    }

    /** All values in order; list headers are split on commas. */
    getAll(name: string): string[] {
        const key = headerKey(name);
        const out: string[] = [];
        for (const [n, v] of this.list) {
            if (headerKey(n) !== key) continue;
            if (LIST_HEADERS.has(key)) out.push(...splitList(v));
            else out.push(v);
        }
        return out;
    }

    entries(): Array<[string, string]> {
        return this.list.map(([n, v]) => [n, v]);
    }

    clone(): SipHeaders {
        return new SipHeaders(this.list);
    }
}

export type SipRequest = {
    kind: "request";
    method: string;
    uri: string;
    headers: SipHeaders;
    body: string;
};

export type SipResponse = {
    kind: "response";
    status: number;
    reason: string;
    headers: SipHeaders;
    body: string;
};

export type SipMessage = SipRequest | SipResponse;

const TOKEN = /^[A-Za-z0-9.!%*_+`'~-]+$/;

/** Parse one SIP datagram. Throws on malformed input. */
export function parseMessage(input: Buffer | string): SipMessage {
    const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
    let headEnd = buf.indexOf("\r\n\r\n");
    let sepLen = 4;
    const lfEnd = buf.indexOf("\n\n");
    if (headEnd < 0 || (lfEnd >= 0 && lfEnd < headEnd)) {
        headEnd = lfEnd;
        sepLen = 2;
    }
    if (headEnd < 0) {
        headEnd = buf.length;
        sepLen = 0;
    }
    const head = buf
        .subarray(0, headEnd)
        .toString("utf8")
        .replace(/^(\r?\n)+/, "");
    const lines = head.split(/\r?\n/);
    const start = lines.shift() ?? "";

    // unfold continuation lines (start with SP/HTAB)
    const rawHeaders: string[] = [];
    for (const line of lines) {
        if (/^[ \t]/.test(line) && rawHeaders.length) rawHeaders[rawHeaders.length - 1] += " " + line.trim();
        else if (line.length) rawHeaders.push(line);
    }
    const headers = new SipHeaders();
    for (const line of rawHeaders) {
        const colon = line.indexOf(":");
        if (colon <= 0) throw new Error(`malformed header line: ${line}`);
        const name = line.slice(0, colon).trim();
        if (!TOKEN.test(name)) throw new Error(`malformed header name: ${name}`);
        headers.append(name, line.slice(colon + 1));
    }

    const bodyStart = headEnd + sepLen;
    const clRaw = headers.get("content-length");
    let body: Buffer;
    if (clRaw !== undefined) {
        const cl = Number(clRaw);
        if (!Number.isInteger(cl) || cl < 0) throw new Error(`bad Content-Length: ${clRaw}`);
        if (bodyStart + cl > buf.length) throw new Error("truncated body");
        body = buf.subarray(bodyStart, bodyStart + cl);
    } else {
        body = buf.subarray(Math.min(bodyStart, buf.length));
    }

    const resp = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/i.exec(start);
    if (resp) {
        return {
            kind: "response",
            status: Number(resp[1]),
            reason: resp[2].trim(),
            headers,
            body: body.toString("utf8"),
        };
    }
    const req = /^([A-Za-z]+)\s+(\S+)\s+SIP\/2\.0$/i.exec(start.trim());
    if (!req) throw new Error(`malformed start line: ${start}`);
    return { kind: "request", method: req[1].toUpperCase(), uri: req[2], headers, body: body.toString("utf8") };
}

/** Serialize; Content-Length is always (re)computed from the body. */
export function serializeMessage(msg: SipMessage): Buffer {
    const start = msg.kind === "request" ? `${msg.method} ${msg.uri} SIP/2.0` : `SIP/2.0 ${msg.status} ${msg.reason}`;
    assertNoNewline(start, "start line");
    const lines = [start];
    for (const [n, v] of msg.headers.entries()) if (headerKey(n) !== "content-length") lines.push(`${n}: ${v}`);
    lines.push(`Content-Length: ${Buffer.byteLength(msg.body, "utf8")}`);
    return Buffer.from(lines.join("\r\n") + "\r\n\r\n" + msg.body, "utf8");
}

// ---------------------------------------------------------------- header value helpers

/** `;a=b;c` → {a:"b", c:""} (keys lowercased, quotes stripped) */
export function parseParams(s: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of splitParams(s)) {
        const eq = part.indexOf("=");
        const k = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
        if (!k) continue;
        let v = eq < 0 ? "" : part.slice(eq + 1).trim();
        if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
        out[k] = v;
    }
    return out;
}

function splitParams(s: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quoted = false;
    for (const ch of s) {
        if (ch === '"') quoted = !quoted;
        if (ch === ";" && !quoted) {
            out.push(cur);
            cur = "";
        } else cur += ch;
    }
    out.push(cur);
    return out.map((p) => p.trim()).filter(Boolean);
}

export type NameAddr = { display: string; uri: string; params: Record<string, string> };

/** `"Name" <sip:u@h;x>;tag=1` or `sip:u@h;tag=1` */
export function parseNameAddr(value: string): NameAddr {
    const v = value.trim();
    const lt = v.indexOf("<");
    if (lt >= 0) {
        const gt = v.indexOf(">", lt);
        if (gt < 0) throw new Error(`malformed name-addr: ${value}`);
        let display = v.slice(0, lt).trim();
        if (display.startsWith('"') && display.endsWith('"')) display = unquote(display);
        return { display, uri: v.slice(lt + 1, gt), params: parseParams(v.slice(gt + 1)) };
    }
    const semi = v.indexOf(";");
    if (semi < 0) return { display: "", uri: v, params: {} };
    return { display: "", uri: v.slice(0, semi), params: parseParams(v.slice(semi)) };
}

function unquote(s: string): string {
    return s.slice(1, -1).replace(/\\(.)/g, "$1");
}

/** Quote a display name; strips control characters (untrusted input such as a Zalo profile name). */
export function quoteDisplay(name: string): string {
    // eslint-disable-next-line no-control-regex
    const clean = name.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    return `"${clean.replace(/(["\\])/g, "\\$1")}"`;
}

export function formatNameAddr(display: string, uri: string, params: Record<string, string> = {}): string {
    const p = Object.entries(params)
        .map(([k, v]) => (v === "" ? `;${k}` : `;${k}=${v}`))
        .join("");
    return `${display ? quoteDisplay(display) + " " : ""}<${uri}>${p}`;
}

export type SipUri = {
    scheme: string;
    user: string;
    host: string;
    port: number | null;
    params: Record<string, string>;
};

/** `sip:user@host:port;params` (headers part `?...` dropped) */
export function parseUri(uri: string): SipUri {
    const m = /^(sips?):(?:([^@]*)@)?(\[[^\]]+\]|[^:;?]+)(?::(\d+))?([^?]*)/i.exec(uri.trim());
    if (!m) throw new Error(`malformed SIP URI: ${uri}`);
    return {
        scheme: m[1].toLowerCase(),
        user: m[2] ?? "",
        host: m[3],
        port: m[4] ? Number(m[4]) : null,
        params: parseParams(m[5] ?? ""),
    };
}

export type Via = {
    transport: string;
    host: string;
    port: number | null;
    params: Record<string, string>;
};

export function parseVia(value: string): Via {
    const m = /^SIP\s*\/\s*2\.0\s*\/\s*([A-Za-z]+)\s+(\[[^\]]+\]|[^:;\s]+)(?::(\d+))?\s*(.*)$/i.exec(value.trim());
    if (!m) throw new Error(`malformed Via: ${value}`);
    return { transport: m[1].toUpperCase(), host: m[2], port: m[3] ? Number(m[3]) : null, params: parseParams(m[4]) };
}

export function parseCSeq(value: string | undefined): { seq: number; method: string } {
    const m = /^(\d+)\s+([A-Za-z]+)$/.exec((value ?? "").trim());
    if (!m) throw new Error(`malformed CSeq: ${value}`);
    return { seq: Number(m[1]), method: m[2].toUpperCase() };
}

// ---------------------------------------------------------------- identifiers

/** RFC 3261 magic-cookie branch */
export function newBranch(): string {
    return "z9hG4bK" + randomBytes(10).toString("hex");
}

export function newTag(): string {
    return randomBytes(6).toString("hex");
}

export function newCallId(host?: string): string {
    const id = randomBytes(12).toString("hex");
    return host ? `${id}@${host}` : id;
}

// ---------------------------------------------------------------- builders

export function makeRequest(method: string, uri: string, headers: Array<[string, string]>, body = ""): SipRequest {
    return { kind: "request", method: method.toUpperCase(), uri, headers: new SipHeaders(headers), body };
}

/** Response to `req` (copies Via, From, To, Call-ID, CSeq; adds a To tag when given and missing). */
export function makeResponse(
    req: SipRequest,
    status: number,
    reason: string,
    opts: { toTag?: string; headers?: Array<[string, string]>; body?: string } = {},
): SipResponse {
    const h = new SipHeaders();
    for (const via of req.headers.getAll("via")) h.append("Via", via);
    const from = req.headers.get("from");
    if (from) h.append("From", from);
    let to = req.headers.get("to") ?? "";
    if (opts.toTag && to && !parseNameAddr(to).params.tag) to += `;tag=${opts.toTag}`;
    if (to) h.append("To", to);
    const callId = req.headers.get("call-id");
    if (callId) h.append("Call-ID", callId);
    const cseq = req.headers.get("cseq");
    if (cseq) h.append("CSeq", cseq);
    for (const [n, v] of opts.headers ?? []) h.append(n, v);
    return { kind: "response", status, reason, headers: h, body: opts.body ?? "" };
}
