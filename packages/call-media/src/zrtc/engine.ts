// Ported from VN-Linux-Family/zalo-for-linux native/engines/zcall (BSD-3-Clause,
// Copyright (c) 2024-now doandat943 and Việt Nam Linux Family). See THIRD_PARTY_NOTICES.md.
// Source: native-engine/engine-core.js (_extendData, answer / 416 flow) and the 1-1 audio path of
// backends/zrtc-media.js (onNegotiated key setup, _sendAudioFrame, _onAudio).

import { EventEmitter } from "node:events";
import { OPUS_CODEC } from "../negotiation.js";
import type { AudioFrame, MediaEngine, MediaNegotiation, MediaServer, MediaStats, PreparedMedia } from "../types.js";
import { MSG_TYPES } from "./packet.js";
import { RelayClient } from "./relay.js";
import type { CreateSocket, Logger, RelayReply } from "./relay.js";
import { AudioRtpSequencer, parseRtpHeader, stripRtpPadding } from "./rtp.js";
import { SrtpReceiver, SrtpSender, masterFromSessId, sessionKeys } from "./srtp.js";
import type { SrtpKeys } from "./srtp.js";

export type ZrtcMediaEngineOptions = {
    /** UDP socket factory (default `dgram.createSocket("udp4")`); tests inject a loopback / fake one */
    createSocket?: CreateSocket;
    log?: Logger;
    /** relay Ping period, default 6000 ms */
    pingMs?: number;
    /** give up reaching a relay after this long, default 3000 ms */
    timeoutMs?: number;
    /** no audio from the peer for this long once started: 'timeout' event, default 20000 ms; 0 disables */
    mediaTimeoutMs?: number;
    /** ReqForward status period, default 1000 ms */
    statusMs?: number;
};

export interface ZrtcMediaEngineEvents {
    /** the relay says the peer hung up */
    peerEnd: [];
    /** no audio from the peer for mediaTimeoutMs */
    timeout: [];
    error: [error: Error];
}

export type ZrtcStats = MediaStats & { rxBad: number; rxReplay: number; relayTx: number; relayRx: number };

/**
 * extendData of the answer: 416 (caller) / 402 (callee), keys as the reference engine sends them.
 * P2P is off (sP2P 0, no candidates): this engine talks to the relay only.
 */
export function buildExtendData({
    role,
    video,
    server,
}: {
    role: "caller" | "callee";
    video: boolean;
    server: MediaServer;
}): Record<string, unknown> {
    const base: Record<string, unknown> = {
        callType: video ? 1 : 0,
        fecTP: 0,
        gccAudio: 1,
        gccEarlyCall: 0,
        gccMode: 1,
        gccSVLR: 1,
        maxFT: 60,
        newZrtc: 1,
        p2p: [],
        packetMode: 2,
        platform: 2,
        sP2P: 0,
        serverAddr: [
            {
                rtcp: server.rtcpaddr,
                rtcpIPv6: server.rtcpIPv6,
                rtp: server.rtpaddr,
                rtpIPv6: server.rtpIPv6,
                tpType: 0,
            },
        ],
        spTcp: 1,
        srtcp: 0,
        srtpMode: 1,
        supportCallBusy: 1,
        supportHevcDecode: 0,
        tpType: 0,
        video: { codec: [{ name: "h264", payload: 97 }] },
    };
    // The callee's 402 adds these (engine-core answer()).
    if (role === "callee") Object.assign(base, { numServers: 0, select2side: 1, supportCallBusy: 0 });
    return base;
}

/**
 * Real 1-1 audio transport: ZRTP relay over UDP, SRTP AES_CM_128_HMAC_SHA1_80 keyed from the
 * session id, RTP PT 112 (Opus 16 kHz, 20 ms). Opus frames in and out; no codec work here.
 * No globals and no zca-js dependency, so it can run in its own process.
 */
export class ZrtcMediaEngine extends EventEmitter<ZrtcMediaEngineEvents> implements MediaEngine {
    readonly silent = false;
    private readonly options: ZrtcMediaEngineOptions;
    private readonly log: Logger;
    private negotiation: MediaNegotiation | null = null;
    private relay: RelayClient | null = null;
    private best: RelayReply | null = null;
    private keys: SrtpKeys | null = null;
    private sender: SrtpSender | null = null;
    private sequencer: AudioRtpSequencer | null = null;
    private readonly receivers = new Map<number, SrtpReceiver>();
    private readonly audioListeners: ((frame: AudioFrame) => void)[] = [];
    private started = false;
    private stopped = false;
    private readonly counters = { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0, rxBad: 0, rxReplay: 0 };

    constructor(options: ZrtcMediaEngineOptions = {}) {
        super();
        this.options = options;
        this.log = options.log ?? (() => {});
    }

    async prepare(negotiation: MediaNegotiation): Promise<PreparedMedia> {
        if (this.relay) throw new Error("prepare() already called");
        if (this.stopped) throw new Error("engine stopped");
        if (!negotiation.servers.length) throw new Error("no media server");
        if (!negotiation.localUid) throw new Error("no local media uid");
        this.keys = sessionKeys(masterFromSessId(negotiation.sessId)); // throws when shorter than 30 bytes
        this.negotiation = negotiation;
        this.sender = new SrtpSender(this.keys);
        this.sequencer = new AudioRtpSequencer(negotiation.localUid >>> 0);

        const relay = new RelayClient({
            role: negotiation.role,
            callId: negotiation.callId,
            localUid: negotiation.localUid,
            peerUid: negotiation.peerUid,
            sessId: negotiation.sessId,
            servers: negotiation.servers,
            createSocket: this.options.createSocket,
            log: this.log,
            pingMs: this.options.pingMs,
            timeoutMs: this.options.timeoutMs,
            statusMs: this.options.statusMs,
            mediaTimeoutMs: this.options.mediaTimeoutMs,
        });
        this.relay = relay;
        relay.on("media", (type, payload) => this.onMedia(type, payload));
        relay.on("peerEnd", () => this.emit("peerEnd"));
        relay.on("timeout", () => this.emit("timeout"));
        relay.on("error", (e) => {
            if (this.listenerCount("error")) this.emit("error", e);
        });

        try {
            this.best = await relay.connect();
        } catch (error) {
            await relay.close();
            throw error;
        }
        const server = this.best.server.raw;
        return {
            server,
            codec: OPUS_CODEC,
            extendData: buildExtendData({ role: negotiation.role, video: negotiation.video, server }),
        };
    }

    /**
     * Start media. The callee keeps the caller's server; a caller passes the `rtpAddress` the peer
     * chose in its answer (unknown or omitted: the fastest server).
     */
    async start(peerRtpAddress?: string): Promise<void> {
        if (!this.relay || !this.negotiation) throw new Error("prepare() first");
        if (this.stopped) throw new Error("engine stopped");
        if (this.started) return;
        const want =
            peerRtpAddress ?? (this.negotiation.role === "callee" ? this.negotiation.servers[0]?.rtpaddr : null);
        this.relay.select(want);
        this.started = true;
        this.log("zrtc: media started");
    }

    /** One Opus frame (20 ms) from our side. Dropped before start() / after stop(). */
    sendAudio(frame: AudioFrame): void {
        if (!this.started || this.stopped || !this.relay || !this.sender || !this.sequencer) return;
        const srtp = this.sender.protect(this.sequencer.next(), frame);
        if (this.relay.sendAudio(srtp)) {
            this.counters.txPackets++;
            this.counters.txBytes += frame.length;
        }
    }

    onAudio(listener: (frame: AudioFrame) => void): void {
        this.audioListeners.push(listener);
    }

    async stop(): Promise<void> {
        if (this.stopped) return;
        this.stopped = true;
        this.started = false;
        const relay = this.relay;
        if (relay) {
            await relay.close();
            relay.removeAllListeners();
        }
        this.log("zrtc: stopped", JSON.stringify(this.stats()));
    }

    stats(): ZrtcStats {
        return {
            ...this.counters,
            relayTx: this.relay?.counters.txPackets ?? 0,
            relayRx: this.relay?.counters.rxPackets ?? 0,
        };
    }

    private onMedia(type: number, payload: Buffer) {
        if (type !== MSG_TYPES.AUDIO_RTP_DOWN || !this.keys || this.stopped || payload.length < 12) return;
        const ssrc = payload.readUInt32BE(8);
        let rx = this.receivers.get(ssrc);
        if (!rx) {
            if (this.receivers.size >= 8) this.receivers.delete(this.receivers.keys().next().value as number);
            rx = new SrtpReceiver(this.keys);
            this.receivers.set(ssrc, rx);
        }
        const res = rx.unprotect(payload);
        if (!res.ok) {
            if (res.reason === "replay" || res.reason === "old") this.counters.rxReplay++;
            else this.counters.rxBad++;
            return;
        }
        const hdr = parseRtpHeader(res.packet.header);
        const opus = stripRtpPadding(!!hdr?.padding, res.packet.payload);
        if (!opus) {
            this.counters.rxBad++;
            return;
        }
        this.relay?.noteAudioReceived();
        this.counters.rxPackets++;
        this.counters.rxBytes += opus.length;
        if (this.counters.rxPackets === 1) this.log("zrtc: first audio from peer");
        const frame = new Uint8Array(opus);
        for (const l of this.audioListeners) {
            try {
                l(frame);
            } catch (error) {
                if (this.listenerCount("error")) this.emit("error", error as Error);
            }
        }
    }
}
