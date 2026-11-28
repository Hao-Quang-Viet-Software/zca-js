// Ported from VN-Linux-Family/zalo-for-linux native/engines/zcall (BSD-3-Clause,
// Copyright (c) 2024-now doandat943 and Việt Nam Linux Family). See THIRD_PARTY_NOTICES.md.
// Source: native-engine/zrtp-packet.js (1-1 call subset: no group / screen share / P2P builders).

/**
 * ZRTP relay packets (1-1 calls).
 *
 *  - Media: 1 byte type + u32 LE server token + payload (client -> server, type 3).
 *    Server -> client media (type 4 audio, 14 video) has the type byte only, RTP right after.
 *  - Control (type 1, client -> server) and reply (type 2, server -> client), 21-byte header:
 *      0 type | 1 magic | 2 u32 0 | 6 u32 seq | 10 u32 local UID | 14 u32 server token
 *      18 u16 cmd | 20 u8 subCmd | 21.. payload           (all integers little endian)
 *  - InitZRTP cmd 11 (caller) / 12 (callee), subCmd 2: payload u32 callId, u32 peer UID,
 *    u16str sessId (+ u16str extra when non-empty). Token 0: the server hands it out in its reply.
 *  - Ping cmd 2 (magic 1, subCmd 1): payload u16str sessId. EndCall cmd 3: payload u32 callId.
 *  - ReqForward cmd 32 (magic 1): relayed to the peer; sub 10 status each second, sub 8 once.
 */

export const MSG_TYPES = {
    CONTROL: 0x01,
    SERVER_REPLY: 0x02,
    AUDIO_RTP: 0x03, // client -> server: 5-byte header + SRTP (RTP PT 112)
    AUDIO_RTP_DOWN: 0x04, // server -> client: 1-byte header + SRTP
    AUDIO_RTCP_PLAIN: 0x05, // plain RTCP audio (transport-cc, SR), not SRTCP
    AUDIO_RTCP: 0x07,
    VIDEO_RTP: 0x0d,
    VIDEO_DOWN: 0x0e,
    VIDEO_RTCP_PLAIN: 0x0f,
    P2P_EXT: 0x7f,
} as const;

export const COMMANDS = {
    PING: 2,
    END_CALL: 3,
    ECHO: 5,
    INIT_CALL_CALLER: 11,
    INIT_CALL_CALLEE: 12,
    CHANGE_ADDRESS: 14,
    REQ_FORWARD: 32,
} as const;

export const MAGIC_BYTE = 0x7e;
export const CONTROL_HEADER_LEN = 21;
export const MEDIA_HEADER_LEN = 5;

export type ControlHeader = {
    msgType?: number;
    magic?: number;
    field02?: number;
    seq?: number;
    uid?: number;
    token?: number;
    cmd: number;
    subCmd?: number;
};

function isMediaType(t: number): boolean {
    return t === 0x03 || t === 0x04 || t === 0x05 || t === 0x07 || t === 0x0d || t === 0x0e || t === 0x0f;
}

function u16String(s: string | Uint8Array): Buffer {
    const data = typeof s === "string" ? Buffer.from(s, "utf8") : Buffer.from(s);
    if (data.length > 0xffff) throw new RangeError("u16 string too long");
    const out = Buffer.allocUnsafe(2 + data.length);
    out.writeUInt16LE(data.length, 0);
    data.copy(out, 2);
    return out;
}

function u32(n: number): Buffer {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(n >>> 0, 0);
    return b;
}

export function wrapMediaPacket({
    msgType = MSG_TYPES.AUDIO_RTP,
    token = 0,
    payload,
}: {
    msgType?: number;
    token?: number;
    payload: Uint8Array;
}): Buffer {
    const buf = Buffer.allocUnsafe(MEDIA_HEADER_LEN + payload.length);
    buf[0] = msgType;
    buf.writeUInt32LE(token >>> 0, 1);
    buf.set(payload, MEDIA_HEADER_LEN);
    return buf;
}

export function buildControlHeader({
    msgType = MSG_TYPES.CONTROL,
    magic = MAGIC_BYTE,
    field02 = 0,
    seq = 0,
    uid = 0,
    token = 0,
    cmd,
    subCmd = 0,
}: ControlHeader): Buffer {
    const buf = Buffer.alloc(CONTROL_HEADER_LEN);
    buf[0] = msgType;
    buf[1] = magic;
    buf.writeUInt32LE(field02 >>> 0, 2);
    buf.writeUInt32LE(seq >>> 0, 6);
    buf.writeUInt32LE(uid >>> 0, 10);
    buf.writeUInt32LE(token >>> 0, 14);
    buf.writeUInt16LE(cmd & 0xffff, 18);
    buf[20] = subCmd & 0xff;
    return buf;
}

/** RequestInitZRTP, sent to every candidate server (the callee: the one server the caller chose). */
export function buildInitZrtpPacket({
    role,
    uid = 0,
    peerUid = 0,
    callId = 0,
    sessId = "",
    extra = "",
    subCmd = 0x02,
}: {
    role: "caller" | "callee";
    uid?: number;
    peerUid?: number;
    callId?: number;
    sessId?: string;
    extra?: string | Uint8Array;
    subCmd?: number;
}): Buffer {
    const header = buildControlHeader({
        magic: MAGIC_BYTE,
        uid,
        cmd: role === "caller" ? COMMANDS.INIT_CALL_CALLER : COMMANDS.INIT_CALL_CALLEE,
        subCmd,
    });
    const parts = [header, u32(callId), u32(peerUid), u16String(sessId)];
    if (extra && extra.length) parts.push(u16String(extra)); // an empty extra is not written
    return Buffer.concat(parts);
}

export function buildPingPacket({
    uid = 0,
    token = 0,
    sessId = "",
}: {
    uid?: number;
    token?: number;
    sessId?: string;
}) {
    // initZRTPPacketRequestPing overwrites the magic with 1.
    return Buffer.concat([
        buildControlHeader({ magic: 0x01, uid, token, cmd: COMMANDS.PING, subCmd: 0x01 }),
        u16String(sessId),
    ]);
}

/** Sent to the chosen server on hangup, and to every other server that answered InitZRTP once one is kept. */
export function buildEndCallPacket({
    uid = 0,
    token = 0,
    callId = 0,
}: {
    uid?: number;
    token?: number;
    callId?: number;
}) {
    return Buffer.concat([
        buildControlHeader({ magic: MAGIC_BYTE, uid, token, cmd: COMMANDS.END_CALL, subCmd: 0 }),
        u32(callId),
    ]);
}

export function buildReqForwardPacket({
    uid = 0,
    token = 0,
    seq = 0,
    subCmd,
    payload = Buffer.alloc(0),
}: {
    uid?: number;
    token?: number;
    seq?: number;
    subCmd: number;
    payload?: Uint8Array;
}): Buffer {
    return Buffer.concat([
        buildControlHeader({ magic: 0x01, seq, uid, token, cmd: COMMANDS.REQ_FORWARD, subCmd }),
        Buffer.from(payload),
    ]);
}

/**
 * ReqForward sub 10 payload: six u32 LE [20, a, 1, 1, audio packets received in the last second, b].
 * a and b are 0 in most captured packets (meaning not known).
 */
export function reqForwardStatus(rxPerSecond: number, a = 0, b5 = 0): Buffer {
    const b = Buffer.alloc(24);
    [20, a, 1, 1, rxPerSecond, b5].forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
    return b;
}

/** ReqForward sub 8 payload, sent once ~0.2 s after media starts. */
export const REQ_FORWARD_START_PAYLOAD: Uint8Array = Uint8Array.from([4, 0, 0, 0, 0, 0, 0, 0]);

export type MediaPacket = {
    isMedia: true;
    msgType: number;
    token?: number;
    payload: Buffer;
    truncated?: boolean;
};

export type ControlPacket = {
    isMedia: false;
    msgType: number;
    magic: number;
    field02: number;
    seq: number;
    uid: number;
    token: number;
    cmd: number;
    subCmd: number;
    data: Buffer;
    /** InitZRTP server reply: 0 = accepted */
    res?: number;
    callId?: number;
    /** InitZRTP server reply: token for media and control headers */
    serverToken?: number;
    /** InitZRTP server reply: our address as the server sees it, "ip|port" */
    publicAddr?: string;
    peerUid?: number;
    sessId?: Buffer;
    extra?: Buffer;
};

export type OtherPacket = { isMedia: false; msgType: number; raw: Buffer; cmd?: undefined };

export type ZrtpPacket = MediaPacket | ControlPacket | OtherPacket;

export function unwrapPacket(buf: Buffer): ZrtpPacket | null {
    if (!Buffer.isBuffer(buf) || buf.length < 1) return null;
    const msgType = buf[0]!;

    if (msgType === MSG_TYPES.AUDIO_RTP_DOWN || msgType === MSG_TYPES.VIDEO_DOWN) {
        return { isMedia: true, msgType, payload: buf.subarray(1) };
    }
    if (isMediaType(msgType)) {
        if (buf.length < MEDIA_HEADER_LEN)
            return { isMedia: true, msgType, truncated: true, payload: buf.subarray(0, 0) };
        return { isMedia: true, msgType, token: buf.readUInt32LE(1), payload: buf.subarray(MEDIA_HEADER_LEN) };
    }

    if ((msgType === MSG_TYPES.CONTROL || msgType === MSG_TYPES.SERVER_REPLY) && buf.length >= CONTROL_HEADER_LEN) {
        const data = buf.subarray(CONTROL_HEADER_LEN);
        const p: ControlPacket = {
            isMedia: false,
            msgType,
            magic: buf[1]!,
            field02: buf.readUInt32LE(2),
            seq: buf.readUInt32LE(6),
            uid: buf.readUInt32LE(10),
            token: buf.readUInt32LE(14),
            cmd: buf.readUInt16LE(18),
            subCmd: buf[20]!,
            data,
        };
        const initCmd = p.cmd === COMMANDS.INIT_CALL_CALLER || p.cmd === COMMANDS.INIT_CALL_CALLEE;
        if (initCmd && msgType === MSG_TYPES.SERVER_REPLY && data.length >= 4) {
            // Server answer to InitZRTP: u32 result, u32 callId, u32 token, u16str "ip|port".
            // A refusal is the result alone.
            p.res = data.readUInt32LE(0);
            if (p.res === 0 && data.length >= 12) {
                p.callId = data.readUInt32LE(4);
                p.serverToken = data.readUInt32LE(8);
                if (data.length >= 14) {
                    const n = data.readUInt16LE(12);
                    p.publicAddr = data.subarray(14, 14 + n).toString("latin1");
                }
            }
        } else if (initCmd && data.length >= 10) {
            p.callId = data.readUInt32LE(0);
            p.peerUid = data.readUInt32LE(4);
            const n1 = data.readUInt16LE(8);
            p.sessId = data.subarray(10, 10 + n1);
            const off = 10 + n1;
            if (data.length >= off + 2) p.extra = data.subarray(off + 2, off + 2 + data.readUInt16LE(off));
        } else if (p.cmd === COMMANDS.PING && data.length >= 2) {
            p.sessId = data.subarray(2, 2 + data.readUInt16LE(0));
        } else if (p.cmd === COMMANDS.END_CALL && data.length >= 4) {
            p.callId = data.readUInt32LE(0);
        }
        return p;
    }

    return { isMedia: false, msgType, raw: buf };
}
