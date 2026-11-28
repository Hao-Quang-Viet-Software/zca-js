// Ported from VN-Linux-Family/zalo-for-linux native/engines/zcall (BSD-3-Clause,
// Copyright (c) 2024-now doandat943 and Việt Nam Linux Family). See THIRD_PARTY_NOTICES.md.
// Source: native-engine/rtp.js (1-1 audio header only) and parseRtp of srtp-aes.js.

/**
 * RTP header of outgoing 1-1 audio, as ZaloCall writes it:
 *   90 70 | seq | ts | ssrc | be de 00 01 | 51 <tw seq hi> <tw seq lo> 00
 * V=2, X=1, PT 112 (opus/16000/1), timestamp +320 per 20 ms frame (16 kHz clock), SSRC = local
 * media UID, one-byte header extension (RFC 8285) id 5 len 2 = transport-wide sequence number,
 * padded to 4 bytes.
 */

export const AUDIO_PT = 112;
/** 20 ms at 16 kHz */
export const FRAME_SAMPLES = 320;
export const TWCC_EXT_ID = 5;
export const AUDIO_RTP_HEADER_LEN = 20;

export type AudioRtpHeader = {
    seq: number;
    ts: number;
    ssrc: number;
    twSeq: number;
    marker?: boolean;
    pt?: number;
};

export function buildAudioRtpHeader({ seq, ts, ssrc, twSeq, marker = false, pt = AUDIO_PT }: AudioRtpHeader): Buffer {
    const h = Buffer.alloc(AUDIO_RTP_HEADER_LEN);
    h[0] = 0x90;
    h[1] = (marker ? 0x80 : 0) | (pt & 0x7f);
    h.writeUInt16BE(seq & 0xffff, 2);
    h.writeUInt32BE(ts >>> 0, 4);
    h.writeUInt32BE(ssrc >>> 0, 8);
    h.writeUInt16BE(0xbede, 12);
    h.writeUInt16BE(1, 14);
    h[16] = (TWCC_EXT_ID << 4) | 1;
    h.writeUInt16BE(twSeq & 0xffff, 17);
    h[19] = 0;
    return h;
}

export type RtpHeaderInfo = {
    version: number;
    padding: boolean;
    marker: boolean;
    pt: number;
    seq: number;
    ts: number;
    ssrc: number;
    csrcs: number[];
    /** header extension profile (0xbede = one-byte), or null */
    extProfile: number | null;
    /** one-byte extension elements (RFC 8285), id -> data */
    extensions: Map<number, Buffer>;
    /** transport-wide sequence (extension id 5), or null */
    twSeq: number | null;
    /** byte length of fixed header + CSRCs + extension */
    headerLength: number;
};

/** Parse any RTP header (CSRC list, X extension; one-byte extension elements decoded). */
export function parseRtpHeader(rtp: Uint8Array): RtpHeaderInfo | null {
    const buf = Buffer.from(rtp.buffer, rtp.byteOffset, rtp.byteLength);
    if (buf.length < 12 || buf[0]! >> 6 !== 2) return null;
    const cc = buf[0]! & 0x0f;
    let off = 12 + 4 * cc;
    if (buf.length < off) return null;
    const csrcs: number[] = [];
    for (let i = 0; i < cc; i++) csrcs.push(buf.readUInt32BE(12 + 4 * i));
    let extProfile: number | null = null;
    const extensions = new Map<number, Buffer>();
    if ((buf[0]! >> 4) & 1) {
        if (buf.length < off + 4) return null;
        extProfile = buf.readUInt16BE(off);
        const words = buf.readUInt16BE(off + 2);
        const start = off + 4;
        const end = start + 4 * words;
        if (end > buf.length) return null;
        if (extProfile === 0xbede) {
            let o = start;
            while (o < end) {
                const b = buf[o]!;
                if (b === 0) {
                    o++; // padding
                    continue;
                }
                const id = b >> 4;
                const len = (b & 0x0f) + 1;
                if (id === 15 || o + 1 + len > end) break;
                extensions.set(id, buf.subarray(o + 1, o + 1 + len));
                o += 1 + len;
            }
        }
        off = end;
    }
    const tw = extensions.get(TWCC_EXT_ID);
    return {
        version: 2,
        padding: !!(buf[0]! & 0x20),
        marker: !!(buf[1]! & 0x80),
        pt: buf[1]! & 0x7f,
        seq: buf.readUInt16BE(2),
        ts: buf.readUInt32BE(4),
        ssrc: buf.readUInt32BE(8),
        csrcs,
        extProfile,
        extensions,
        twSeq: tw && tw.length >= 2 ? tw.readUInt16BE(0) : null,
        headerLength: off,
    };
}

/** RTP payload with the padding (P bit, last byte = count) removed; null when the padding is invalid. */
export function stripRtpPadding(padding: boolean, payload: Buffer): Buffer | null {
    if (!padding) return payload;
    if (!payload.length) return null;
    const n = payload[payload.length - 1]!;
    if (n === 0 || n > payload.length) return null;
    return payload.subarray(0, payload.length - n);
}

/** Sequence / timestamp state of the outgoing audio stream (random start, as the reference). */
export class AudioRtpSequencer {
    seq: number;
    ts: number;
    twSeq = 1;

    constructor(
        readonly ssrc: number,
        random: () => number = Math.random,
    ) {
        this.seq = Math.floor(random() * 0x8000);
        this.ts = Math.floor(random() * 0x7fffffff);
    }

    /** Header for the next 20 ms frame, then advance seq / ts / transport-wide seq. */
    next(): Buffer {
        const h = buildAudioRtpHeader({ seq: this.seq, ts: this.ts, ssrc: this.ssrc, twSeq: this.twSeq });
        this.seq = (this.seq + 1) & 0xffff;
        this.ts = (this.ts + FRAME_SAMPLES) >>> 0;
        this.twSeq = (this.twSeq + 1) & 0xffff;
        return h;
    }
}
