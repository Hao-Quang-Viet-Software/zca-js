/**
 * HTTP Digest authentication for SIP 401/407 challenges (RFC 2617, RFC 7616 MD5 / SHA-256, qop=auth or none).
 */
import { createHash, randomBytes } from "node:crypto";

export type DigestChallenge = {
    realm: string;
    nonce: string;
    opaque?: string;
    algorithm: string;
    qop: string[];
    stale: boolean;
};

/** Parse `Digest realm="x", nonce="y", qop="auth,auth-int", algorithm=MD5` */
export function parseChallenge(value: string): DigestChallenge {
    const m = /^\s*Digest\s+(.*)$/is.exec(value);
    if (!m) throw new Error(`not a Digest challenge: ${value}`);
    const p = parseAuthParams(m[1]);
    if (!p.realm || p.nonce === undefined) throw new Error("Digest challenge without realm/nonce");
    return {
        realm: p.realm,
        nonce: p.nonce,
        opaque: p.opaque,
        algorithm: (p.algorithm ?? "MD5").toUpperCase(),
        qop: (p.qop ?? "")
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        stale: (p.stale ?? "").toLowerCase() === "true",
    };
}

/** `a="b, c", d=e` → {a:"b, c", d:"e"} (keys lowercased) */
export function parseAuthParams(s: string): Record<string, string> {
    const out: Record<string, string> = {};
    const re = /\s*([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]*))\s*,?/gy;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
        out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
        if (re.lastIndex >= s.length) break;
    }
    return out;
}

function hashFn(algorithm: string): (s: string) => string {
    const base = algorithm.replace(/-SESS$/i, "").toUpperCase();
    const name = base === "MD5" ? "md5" : base === "SHA-256" ? "sha256" : null;
    if (!name) throw new Error(`unsupported Digest algorithm: ${algorithm}`);
    return (s) => createHash(name).update(s, "utf8").digest("hex");
}

export type DigestInput = {
    username: string;
    password: string;
    method: string;
    uri: string;
    challenge: DigestChallenge;
    /** request count for this nonce, default 1 */
    nc?: number;
    /** fixed cnonce (tests); random by default */
    cnonce?: string;
};

/** Compute the `response` value. */
export function digestResponse(input: DigestInput): { response: string; qop?: string; nc: string; cnonce: string } {
    const { challenge: ch } = input;
    const H = hashFn(ch.algorithm);
    const cnonce = input.cnonce ?? randomBytes(8).toString("hex");
    const nc = (input.nc ?? 1).toString(16).padStart(8, "0");
    let ha1 = H(`${input.username}:${ch.realm}:${input.password}`);
    if (/-SESS$/i.test(ch.algorithm)) ha1 = H(`${ha1}:${ch.nonce}:${cnonce}`);
    const ha2 = H(`${input.method}:${input.uri}`);
    if (ch.qop.includes("auth")) {
        return { response: H(`${ha1}:${ch.nonce}:${nc}:${cnonce}:auth:${ha2}`), qop: "auth", nc, cnonce };
    }
    if (ch.qop.length) throw new Error(`unsupported qop: ${ch.qop.join(",")}`);
    return { response: H(`${ha1}:${ch.nonce}:${ha2}`), nc, cnonce };
}

function q(s: string): string {
    return `"${s.replace(/(["\\])/g, "\\$1")}"`;
}

/** Full `Authorization` / `Proxy-Authorization` header value. */
export function authorizationHeader(input: DigestInput): string {
    const ch = input.challenge;
    const r = digestResponse(input);
    const parts = [
        `username=${q(input.username)}`,
        `realm=${q(ch.realm)}`,
        `nonce=${q(ch.nonce)}`,
        `uri=${q(input.uri)}`,
        `response=${q(r.response)}`,
        `algorithm=${ch.algorithm}`,
    ];
    if (ch.opaque !== undefined) parts.push(`opaque=${q(ch.opaque)}`);
    if (r.qop) parts.push(`qop=${r.qop}`, `nc=${r.nc}`, `cnonce=${q(r.cnonce)}`);
    return "Digest " + parts.join(", ");
}
