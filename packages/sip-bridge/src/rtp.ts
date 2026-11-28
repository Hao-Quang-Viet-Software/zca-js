/**
 * Plain RTP (RFC 3550) over UDP carrying Opus (RFC 7587). No SRTP, no RTCP, no jitter buffer.
 *
 * Opus RTP always uses a 48 kHz clock whatever the content's sample rate: +960 per 20 ms frame.
 */
import { randomInt } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { EventEmitter } from "node:events";

export const OPUS_CLOCK_RATE = 48_000;

/** RTP timestamp increment for one frame of `frameMs` at the Opus clock */
export function opusTimestampStep(frameMs = 20): number {
    return (OPUS_CLOCK_RATE * frameMs) / 1000;
}

/** timestamp of the n-th frame (0-based), wrapping at 2^32 */
export function rtpTimestampFor(base: number, frameIndex: number, frameMs = 20): number {
    return (base + frameIndex * opusTimestampStep(frameMs)) % 2 ** 32;
}

export type RtpPacket = {
    payloadType: number;
    marker: boolean;
    sequence: number;
    timestamp: number;
    ssrc: number;
    payload: Uint8Array;
};

export function buildRtpPacket(p: RtpPacket): Buffer {
    const buf = Buffer.alloc(12 + p.payload.length);
    buf[0] = 0x80; // V=2, no padding/extension/CSRC
    buf[1] = (p.marker ? 0x80 : 0) | (p.payloadType & 0x7f);
    buf.writeUInt16BE(p.sequence & 0xffff, 2);
    buf.writeUInt32BE(p.timestamp >>> 0, 4);
    buf.writeUInt32BE(p.ssrc >>> 0, 8);
    buf.set(p.payload, 12);
    return buf;
}

/** Parse an RTP packet (handles CSRCs, header extension, padding). Null when it is not RTP v2. */
export function parseRtpPacket(buf: Uint8Array): RtpPacket | null {
    if (buf.length < 12) return null;
    const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    if (b[0] >> 6 !== 2) return null;
    const padding = (b[0] & 0x20) !== 0;
    const extension = (b[0] & 0x10) !== 0;
    const cc = b[0] & 0x0f;
    let offset = 12 + cc * 4;
    if (extension) {
        if (b.length < offset + 4) return null;
        offset += 4 + b.readUInt16BE(offset + 2) * 4;
    }
    let end = b.length;
    if (padding) end -= b[b.length - 1];
    if (offset > end) return null;
    return {
        payloadType: b[1] & 0x7f,
        marker: (b[1] & 0x80) !== 0,
        sequence: b.readUInt16BE(2),
        timestamp: b.readUInt32BE(4),
        ssrc: b.readUInt32BE(8),
        payload: new Uint8Array(b.subarray(offset, end)),
    };
}

/** Signed distance a→b in 16-bit sequence space */
export function seqDelta(a: number, b: number): number {
    const d = (b - a) & 0xffff;
    return d >= 0x8000 ? d - 0x10000 : d;
}

/**
 * Drops duplicates and packets older than the newest one seen (late reordered packets would only
 * confuse the Opus decoder downstream). Resets on SSRC change or a big jump.
 */
export class SequenceGuard {
    private ssrc: number | null = null;
    private highest = 0;

    accept(ssrc: number, seq: number): boolean {
        if (this.ssrc !== ssrc) {
            this.ssrc = ssrc;
            this.highest = seq;
            return true;
        }
        const d = seqDelta(this.highest, seq);
        if (d > 0 || d < -3000) {
            // newer, or a restart far behind: take it
            this.highest = seq;
            return true;
        }
        return false;
    }
}

export type RtpStats = { rxPackets: number; txPackets: number; rxBytes: number; txBytes: number; dropped: number };

export type RtpSessionOptions = {
    localHost: string;
    /** 0 = any free port */
    localPort?: number;
    payloadType?: number;
    dtmfPayloadType?: number | null;
    /** latch the send address to where packets come from (symmetric RTP), default true */
    symmetric?: boolean;
    frameMs?: number;
};

interface RtpSessionEvents {
    audio: [frame: Uint8Array];
    /** RFC 4733 telephone-event: event code (0-9 digits, 10 '*', 11 '#'), end bit */
    dtmf: [event: number, end: boolean];
    latched: [address: string, port: number];
    error: [error: unknown];
}

export class RtpSession extends EventEmitter<RtpSessionEvents> {
    private socket: Socket | null = null;
    private remote: { address: string; port: number } | null = null;
    private latched = false;
    private readonly ssrc = randomInt(0, 2 ** 32);
    private seq = randomInt(0, 0x10000);
    private readonly tsBase = randomInt(0, 2 ** 32);
    private frames = 0;
    private readonly guard = new SequenceGuard();
    private readonly st: RtpStats = { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0, dropped: 0 };
    private payloadType: number;
    private dtmfPayloadType: number | null;
    private boundPort = 0;

    constructor(private readonly opts: RtpSessionOptions) {
        super();
        this.payloadType = opts.payloadType ?? 111;
        this.dtmfPayloadType = opts.dtmfPayloadType ?? null;
    }

    get localPort(): number {
        return this.boundPort;
    }

    async open(): Promise<void> {
        if (this.socket) return;
        const sock = createSocket({ type: this.opts.localHost.includes(":") ? "udp6" : "udp4" });
        await new Promise<void>((resolve, reject) => {
            sock.once("error", reject);
            sock.bind(this.opts.localPort ?? 0, this.opts.localHost, () => {
                sock.off("error", reject);
                resolve();
            });
        });
        sock.on("error", (e) => this.emit("error", e));
        sock.on("message", (msg, rinfo) => this.onPacket(msg, rinfo.address, rinfo.port));
        this.socket = sock;
        this.boundPort = sock.address().port;
    }

    /** Where to send (from the SDP answer). Payload types from the answer, too. */
    setRemote(address: string, port: number, payloadType?: number, dtmfPayloadType?: number | null) {
        this.remote = { address, port };
        this.latched = false;
        if (payloadType !== undefined) this.payloadType = payloadType;
        if (dtmfPayloadType !== undefined) this.dtmfPayloadType = dtmfPayloadType;
    }

    /** Send one 20 ms Opus frame. */
    sendFrame(frame: Uint8Array): void {
        if (!this.socket || !this.remote) return;
        const pkt = buildRtpPacket({
            payloadType: this.payloadType,
            marker: this.frames === 0,
            sequence: this.seq,
            timestamp: rtpTimestampFor(this.tsBase, this.frames, this.opts.frameMs ?? 20),
            ssrc: this.ssrc,
            payload: frame,
        });
        this.seq = (this.seq + 1) & 0xffff;
        this.frames++;
        this.st.txPackets++;
        this.st.txBytes += frame.length;
        this.socket.send(pkt, this.remote.port, this.remote.address);
    }

    stats(): RtpStats {
        return { ...this.st };
    }

    async close(): Promise<void> {
        const s = this.socket;
        this.socket = null;
        if (s) await new Promise<void>((r) => s.close(() => r()));
    }

    private onPacket(msg: Buffer, address: string, port: number) {
        const pkt = parseRtpPacket(msg);
        if (!pkt) return;
        const isAudio = pkt.payloadType === this.payloadType;
        const isDtmf = this.dtmfPayloadType !== null && pkt.payloadType === this.dtmfPayloadType;
        if (!isAudio && !isDtmf) {
            this.st.dropped++;
            return;
        }
        if ((this.opts.symmetric ?? true) && !this.latched) {
            this.latched = true;
            if (!this.remote || this.remote.address !== address || this.remote.port !== port) {
                this.remote = { address, port };
                this.emit("latched", address, port);
            }
        }
        if (!this.guard.accept(pkt.ssrc, pkt.sequence)) {
            this.st.dropped++;
            return;
        }
        this.st.rxPackets++;
        this.st.rxBytes += pkt.payload.length;
        if (isAudio) this.emit("audio", pkt.payload);
        else if (pkt.payload.length >= 4) this.emit("dtmf", pkt.payload[0], (pkt.payload[1] & 0x80) !== 0);
    }
}
