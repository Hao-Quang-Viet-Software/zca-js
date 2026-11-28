import { OPUS_CODEC } from "./negotiation.js";
import type { AudioFrame, MediaEngine, MediaNegotiation, MediaStats, PreparedMedia } from "./types.js";

/**
 * Engine that moves no audio and opens no socket. For signaling tests only:
 * answering with it gives the caller silence, so the controller refuses unless told otherwise.
 */
export class NullMediaEngine implements MediaEngine {
    readonly silent = true;
    private negotiation: MediaNegotiation | null = null;

    async prepare(negotiation: MediaNegotiation): Promise<PreparedMedia> {
        this.negotiation = negotiation;
        const server = negotiation.servers[0];
        if (!server) throw new Error("no media server");
        return { server, codec: OPUS_CODEC };
    }

    async start(): Promise<void> {
        if (!this.negotiation) throw new Error("prepare() first");
    }

    sendAudio(frame: AudioFrame): void {
        void frame;
    }

    onAudio(listener: (frame: AudioFrame) => void): void {
        void listener;
    }

    async stop(): Promise<void> {
        this.negotiation = null;
    }

    stats(): MediaStats {
        return { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0 };
    }
}

/**
 * Placeholder for the real transport: ZRTP relay over UDP (port 4200 for 1-1), SRTP
 * AES_CM_128_HMAC_SHA1_80 keyed from the session id, Opus 16 kHz / 20 ms, RTP PT 112.
 * Reference implementation to port: zalo-for-linux `native/engines/zcall` (BSD-3-Clause).
 *
 * ON HOLD until (a) 1-1 signaling is validated on a Zalo test account and
 * (b) the UDP path through the company proxy is confirmed (#3810).
 */
export class ZrtcMediaEngine implements MediaEngine {
    readonly silent = false;

    private notReady(): never {
        throw new Error("ZrtcMediaEngine is not implemented yet (waiting for signaling PoC + UDP path)");
    }

    async prepare(): Promise<PreparedMedia> {
        return this.notReady();
    }

    async start(): Promise<void> {
        this.notReady();
    }

    sendAudio(): void {
        this.notReady();
    }

    onAudio(): void {
        this.notReady();
    }

    async stop(): Promise<void> {}

    stats(): MediaStats {
        return { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0 };
    }
}
