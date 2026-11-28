// Ported from VN-Linux-Family/zalo-for-linux native/engines/zcall (BSD-3-Clause,
// Copyright (c) 2024-now doandat943 and Việt Nam Linux Family). See THIRD_PARTY_NOTICES.md.
// Source: native-engine/srtp-aes.js (KDF, packet IV, protect/unprotect) and the ROC fallback of
// backends/zrtc-media.js (unprotectWithTracker). The replay window and the index estimation of
// SrtpReceiver are written from RFC 3711 sections 3.3.1 / 3.3.2.

/**
 * SRTP AES_CM_128_HMAC_SHA1_80 as Zalo zrtc uses it for 1-1 calls (libsrtp2 profile):
 *  - master key (16) + master salt (14) = the first 30 bytes of the session id
 *    (parseCallConfig, when zrtc_config.srtpKey is empty);
 *  - session keys by the RFC 3711 KDF, key derivation rate 0;
 *  - 10-byte HMAC-SHA1 tag over header + encrypted payload + ROC.
 * RTCP is sent plain on 1-1 calls (extendData srtcp: 0), so there is no SRTCP here.
 */

import { createCipheriv, createHmac, timingSafeEqual } from "node:crypto";

export const SRTP_TAG_LEN = 10;
export const SRTP_MASTER_LEN = 30;

export type SrtpKeys = {
    /** session encryption key, 16 bytes */
    enc: Buffer;
    /** session authentication key, 20 bytes */
    auth: Buffer;
    /** session salt, 14 bytes */
    salt: Buffer;
};

/** AES-128 counter mode keystream from a 16-byte IV (the low 16 bits are the block counter). */
export function aesCmKeystream(key: Uint8Array, iv16: Uint8Array, length: number): Buffer {
    if (iv16.length !== 16) throw new RangeError("IV must be 16 bytes");
    if (length > 16 * 0x10000) throw new RangeError("AES-CM keystream limited to 2^16 blocks");
    const c = createCipheriv("aes-128-ctr", key, iv16);
    return Buffer.concat([c.update(Buffer.alloc(length)), c.final()]);
}

/** RFC 3711 §4.3.1 key derivation, key_derivation_rate 0 (r = 0). */
export function kdf(masterKey: Uint8Array, masterSalt: Uint8Array, label: number, length: number): Buffer {
    const x = Buffer.alloc(16);
    Buffer.from(masterSalt).copy(x, 0, 0, Math.min(14, masterSalt.length));
    x[7]! ^= label; // key_id = label || r(48 bits), right-aligned against the 112-bit salt
    return aesCmKeystream(masterKey, x, length);
}

export function sessionKeys(master30: Uint8Array): SrtpKeys {
    if (master30.length < SRTP_MASTER_LEN) throw new TypeError("master key+salt must be 30 bytes");
    const mk = master30.subarray(0, 16);
    const ms = master30.subarray(16, 30);
    return { enc: kdf(mk, ms, 0x00, 16), auth: kdf(mk, ms, 0x01, 20), salt: kdf(mk, ms, 0x02, 14) };
}

export function masterFromSessId(sessId: string | Uint8Array): Buffer {
    const b = typeof sessId === "string" ? Buffer.from(sessId, "utf8") : Buffer.from(sessId);
    if (b.length < SRTP_MASTER_LEN) throw new TypeError("sessId shorter than 30 bytes");
    return b.subarray(0, SRTP_MASTER_LEN);
}

/** IV = (salt * 2^16) XOR (SSRC * 2^64) XOR (index * 2^16), RFC 3711 §4.1.1. */
export function packetIv(sessionSalt: Uint8Array, ssrc: number, seq: number, roc = 0): Buffer {
    const iv = Buffer.alloc(16);
    iv.writeUInt32BE(ssrc >>> 0, 4);
    iv.writeUInt32BE(roc >>> 0, 8); // index = ROC || SEQ, 48 bits, shifted left 16
    iv.writeUInt16BE(seq & 0xffff, 12);
    for (let i = 0; i < 14 && i < sessionSalt.length; i++) iv[i]! ^= sessionSalt[i]!;
    return iv;
}

export type RtpView = { seq: number; ssrc: number; header: Buffer; payload: Buffer };

/** Split RTP into header (fixed + CSRC + extension) and payload. */
export function splitRtp(buf: Buffer): RtpView | null {
    if (buf.length < 12 || buf[0]! >> 6 !== 2) return null;
    let off = 12 + 4 * (buf[0]! & 0x0f);
    if ((buf[0]! >> 4) & 1) {
        if (buf.length < off + 4) return null;
        off += 4 + 4 * buf.readUInt16BE(off + 2);
    }
    if (off > buf.length) return null;
    return {
        seq: buf.readUInt16BE(2),
        ssrc: buf.readUInt32BE(8),
        header: buf.subarray(0, off),
        payload: buf.subarray(off),
    };
}

function xorInto(data: Uint8Array, ks: Uint8Array): Buffer {
    const out = Buffer.allocUnsafe(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ ks[i]!;
    return out;
}

function tag(keys: SrtpKeys, header: Uint8Array, body: Uint8Array, roc: number): Buffer {
    const rocBuf = Buffer.alloc(4);
    rocBuf.writeUInt32BE(roc >>> 0, 0);
    return createHmac("sha1", keys.auth).update(header).update(body).update(rocBuf).digest().subarray(0, SRTP_TAG_LEN);
}

/** header (with extension) + payload -> SRTP packet. seq and SSRC are read from the header. */
export function protectRtp(header: Buffer, payload: Uint8Array, keys: SrtpKeys, roc = 0): Buffer {
    const seq = header.readUInt16BE(2);
    const ssrc = header.readUInt32BE(8);
    const body = xorInto(payload, aesCmKeystream(keys.enc, packetIv(keys.salt, ssrc, seq, roc), payload.length));
    return Buffer.concat([header, body, tag(keys, header, body, roc)]);
}

export type UnprotectedRtp = { seq: number; ssrc: number; header: Buffer; payload: Buffer };

/** SRTP packet -> header + plain payload, or null when the tag does not match. */
export function unprotectRtp(packet: Buffer, keys: SrtpKeys, roc = 0): UnprotectedRtp | null {
    const p = splitRtp(packet);
    if (!p || p.payload.length < SRTP_TAG_LEN) return null;
    const body = p.payload.subarray(0, p.payload.length - SRTP_TAG_LEN);
    const got = p.payload.subarray(p.payload.length - SRTP_TAG_LEN);
    if (!timingSafeEqual(tag(keys, p.header, body, roc), got)) return null;
    const plain = xorInto(body, aesCmKeystream(keys.enc, packetIv(keys.salt, p.ssrc, p.seq, roc), body.length));
    return { seq: p.seq, ssrc: p.ssrc, header: p.header, payload: plain };
}

/** Sending side: keeps the rollover counter of one SSRC. */
export class SrtpSender {
    private roc = 0;
    private lastSeq: number | null = null;

    constructor(private readonly keys: SrtpKeys) {}

    protect(header: Buffer, payload: Uint8Array): Buffer {
        const seq = header.readUInt16BE(2);
        if (this.lastSeq !== null && seq < this.lastSeq && this.lastSeq - seq > 0x8000) this.roc = (this.roc + 1) >>> 0;
        this.lastSeq = seq;
        return protectRtp(header, payload, this.keys, this.roc);
    }

    get rolloverCounter(): number {
        return this.roc;
    }
}

export type SrtpReceiveResult =
    | { ok: true; packet: UnprotectedRtp; index: number; roc: number }
    | { ok: false; reason: "malformed" | "auth" | "replay" | "old" };

export type SrtpReceiverOptions = {
    /** replay window in packets, default 128 */
    window?: number;
    /**
     * An authenticated packet this many packets behind the highest index is taken as the peer
     * resetting its sequence (seen across network switches), and the window restarts there.
     * Default 1024 (about 20 s of 20 ms audio); 0 disables.
     */
    resetGap?: number;
};

/** Receiving side for one SSRC: ROC estimate (RFC 3711 §3.3.1), replay window (§3.3.2). */
export class SrtpReceiver {
    private highest: number | null = null; // highest authenticated index (ROC * 2^16 + SEQ)
    private seen = 0n; // bit i = index (highest - i) was received
    private readonly window: number;
    private readonly resetGap: number;

    constructor(
        private readonly keys: SrtpKeys,
        options: SrtpReceiverOptions = {},
    ) {
        this.window = Math.max(1, Math.min(1024, options.window ?? 128));
        this.resetGap = options.resetGap ?? 1024;
    }

    /** RFC 3711 §3.3.1 guess of the ROC for `seq`. */
    guessRoc(seq: number): number {
        if (this.highest === null) return 0;
        const roc = Math.floor(this.highest / 0x10000);
        const sl = this.highest % 0x10000;
        if (sl < 0x8000) return seq - sl > 0x8000 && roc > 0 ? roc - 1 : roc;
        return sl - 0x8000 > seq ? roc + 1 : roc;
    }

    unprotect(packet: Buffer): SrtpReceiveResult {
        if (packet.length < 12) return { ok: false, reason: "malformed" };
        const seq = packet.readUInt16BE(2);
        const guess = this.guessRoc(seq);
        let roc = guess;
        let got = unprotectRtp(packet, this.keys, roc);
        if (!got) {
            // ROC fallbacks from the reference engine: the peer reset its ROC, or a jump across 0.
            for (const cand of [0, guess + 1, guess - 1]) {
                if (cand < 0 || cand === guess) continue;
                got = unprotectRtp(packet, this.keys, cand);
                if (got) {
                    roc = cand;
                    break;
                }
            }
        }
        if (!got) return { ok: false, reason: splitRtp(packet) ? "auth" : "malformed" };

        const index = roc * 0x10000 + seq;
        if (this.highest === null || index > this.highest) {
            const shift = this.highest === null ? this.window : index - this.highest;
            this.seen = shift >= this.window ? 1n : ((this.seen << BigInt(shift)) | 1n) & this.mask();
            this.highest = index;
        } else {
            const delta = this.highest - index;
            if (delta >= this.window) {
                if (this.resetGap > 0 && delta >= this.resetGap) {
                    this.highest = index;
                    this.seen = 1n;
                } else return { ok: false, reason: "old" };
            } else {
                const bit = 1n << BigInt(delta);
                if (this.seen & bit) return { ok: false, reason: "replay" };
                this.seen |= bit;
            }
        }
        return { ok: true, packet: got, index, roc };
    }

    private mask(): bigint {
        return (1n << BigInt(this.window)) - 1n;
    }
}
