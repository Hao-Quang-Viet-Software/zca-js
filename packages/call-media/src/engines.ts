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

// The real engine (ZRTP relay + SRTP, Opus RTP) lives in ./zrtc/engine.ts.
export { ZrtcMediaEngine } from "./zrtc/engine.js";
