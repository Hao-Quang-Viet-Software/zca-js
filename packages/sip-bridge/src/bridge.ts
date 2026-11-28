/**
 * ZaloSipBridge: present each incoming Zalo 1-1 call to a SIP PBX (FreeSWITCH / hCall) as an inbound
 * trunk call, and pipe Opus frames both ways without transcoding.
 *
 *   Zalo incoming ──► INVITE (From "peer name" <sip:zalo-<peerId>@domain>, X-Zalo-*) ──► PBX
 *   PBX 200 OK    ──► controller.accept()  → engine.onAudio → RTP → PBX, PBX RTP → engine.sendAudio
 *   PBX 4xx-6xx / timeout ──► controller.decline()
 *   PBX BYE       ──► controller.hangup()
 *   Zalo ended    ──► CANCEL (not answered yet) or BYE
 */
import { EventEmitter } from "node:events";
import { RtpSession, type RtpStats } from "./rtp.js";
import { DTMF_PT, OPUS_PT, buildOffer, parseAnswer, type SdpAnswer } from "./sdp.js";
import { UdpTransport, type SipTransport } from "./sip/transport.js";
import { SipUa, type SipAuth, type SipCall, type SipLogEntry, type SipTimers } from "./sip/ua.js";
import type { AudioFrame, CallControllerLike, MediaEngineLike, ZaloCallInfo } from "./types.js";

export type ZaloSipBridgeOptions = {
    pbx: { host: string; port?: number; transport?: "udp" };
    /** our address: SIP Via/Contact, SDP c=, RTP bind */
    localHost: string;
    /** SIP port, default 0 (any) */
    localSipPort?: number;
    /** RTP port, default 0 (any). A fixed port allows only one call at a time. */
    localRtpPort?: number;
    /** Request-URI / To user: the hotline or extension the PBX routes on (e.g. "zalo") */
    toUser: string;
    /** host part of From/To/Request-URI */
    domain: string;
    auth?: SipAuth;
    /** From display name, default the Zalo peer name */
    fromDisplay?: (info: ZaloCallInfo) => string;
    extraHeaders?: Record<string, string> | ((info: ZaloCallInfo) => Record<string, string>);
    /** when to answer the Zalo call: PBX 200 OK ("connected", default) or 18x with SDP ("early") */
    answerOn?: "connected" | "early";
    /** give up (CANCEL + decline) when the PBX has not answered in time, default 30 s; 0 disables */
    ringTimeoutMs?: number;
    userAgent?: string;
    /** SIP timers (tests) */
    timers?: Partial<SipTimers>;
    /** inject a transport (tests); default UDP on localHost:localSipPort */
    transport?: SipTransport;
};

/** Lower-level input: one Zalo call and how to act on it */
export type CallHandle = {
    info: ZaloCallInfo;
    /** answer the Zalo call (media engine gets created) */
    accept(): Promise<void>;
    decline(): Promise<void>;
    hangup(): Promise<void>;
    /** the call's media engine, available once `accept()` resolved */
    media(): MediaEngineLike | null;
};

export type BridgeEndReason =
    | "pbx_rejected" // 4xx-6xx
    | "pbx_timeout" // no final response (Timer B) or ring timeout
    | "pbx_hangup" // BYE from the PBX
    | "zalo_ended" // the Zalo side ended (we sent CANCEL/BYE)
    | "codec_mismatch" // answer without opus
    | "media_error"
    | "error";

interface ZaloSipBridgeEvents {
    dialing: [info: ZaloCallInfo, sipCallId: string];
    progress: [callId: string, status: number, reason: string];
    /** the PBX answered (200) */
    answered: [callId: string, answer: SdpAnswer];
    /** the Zalo call was accepted and audio is wired */
    bridged: [callId: string];
    failed: [callId: string, status: number, reason: string];
    ended: [callId: string, reason: BridgeEndReason, detail: string, stats: RtpStats];
    dtmf: [callId: string, event: number, end: boolean];
    sip: [entry: SipLogEntry];
    error: [error: unknown, callId: string | null];
}

const SAFE_USER = /[^A-Za-z0-9._~-]/g;

export class ZaloSipBridge extends EventEmitter<ZaloSipBridgeEvents> {
    readonly ua: SipUa;
    private starting: Promise<void> | null = null;
    private readonly calls = new Map<string, BridgedCall>();

    constructor(readonly options: ZaloSipBridgeOptions) {
        super();
        if (options.pbx.transport && options.pbx.transport !== "udp") throw new Error("only UDP is supported");
        this.ua = new SipUa({
            transport: options.transport ?? new UdpTransport(options.localHost, options.localSipPort ?? 0),
            pbx: { host: options.pbx.host, port: options.pbx.port ?? 5060 },
            domain: options.domain,
            auth: options.auth,
            userAgent: options.userAgent,
            timers: options.timers,
        });
        this.ua.on("message", (e) => this.emit("sip", e));
        this.ua.on("error", (e) => this.emit("error", e, null));
    }

    start(): Promise<void> {
        this.starting ??= this.ua.start();
        return this.starting;
    }

    async stop(): Promise<void> {
        await Promise.all([...this.calls.values()].map((c) => c.zaloEnded("bridge_stop")));
        await this.ua.stop();
        this.starting = null;
    }

    get activeCalls(): number {
        return this.calls.size;
    }

    /** Bridge one call. Resolves once the INVITE is out (or the call failed to start). */
    bridgeCall(handle: CallHandle): BridgedCall {
        const call = new BridgedCall(this, handle);
        this.calls.set(handle.info.callId, call);
        call.once("finished", () => this.calls.delete(handle.info.callId));
        void call.run();
        return call;
    }

    /**
     * Drive a CallController: every `incoming` call is dialed into the PBX.
     * `getMedia` returns the engine the controller created for the current call (see `captureMedia`).
     * Returns a function that detaches the listeners.
     */
    attach(controller: CallControllerLike, getMedia: () => MediaEngineLike | null): () => void {
        const onIncoming = (info: ZaloCallInfo) => {
            this.bridgeCall({
                info,
                accept: () => controller.accept(),
                decline: () => controller.decline(),
                hangup: () => controller.hangup(),
                media: getMedia,
            });
        };
        const onEnded = (reason: string, callId: string) => {
            void this.calls.get(callId)?.zaloEnded(reason);
        };
        controller.on("incoming", onIncoming);
        controller.on("ended", onEnded);
        return () => {
            controller.off("incoming", onIncoming);
            controller.off("ended", onEnded);
        };
    }

    /** @internal */
    callOptions(info: ZaloCallInfo) {
        const o = this.options;
        const peer = info.peerId.replace(SAFE_USER, "");
        const extra = typeof o.extraHeaders === "function" ? o.extraHeaders(info) : (o.extraHeaders ?? {});
        const headers: Array<[string, string]> = [
            ["X-Zalo-Peer-Id", peer],
            ["X-Zalo-Call-Id", info.callId.replace(SAFE_USER, "")],
            ...Object.entries(extra),
        ];
        return {
            toUser: o.toUser,
            fromUser: `zalo-${peer}`,
            fromDisplay: o.fromDisplay ? o.fromDisplay(info) : info.peerName || peer,
            headers,
        };
    }
}

/** Wrap a media engine factory so the bridge can find the engine the controller created. */
export function captureMedia<E extends MediaEngineLike>(
    factory: () => E,
): { create: () => E; current: () => E | null } {
    let last: E | null = null;
    return {
        create: () => (last = factory()),
        current: () => last,
    };
}

type BridgeState = "starting" | "dialing" | "answering" | "bridged" | "ended";

interface BridgedCallEvents {
    finished: [];
}

/** One Zalo call ↔ one SIP dialog */
export class BridgedCall extends EventEmitter<BridgedCallEvents> {
    private state: BridgeState = "starting";
    private rtp: RtpSession | null = null;
    private sip: SipCall | null = null;
    private ringTimer: ReturnType<typeof setTimeout> | null = null;
    private zaloAnswered = false;
    private zaloEndRequested = false;
    private readonly finishedPromise: Promise<void>;
    private resolveFinished!: () => void;

    constructor(
        private readonly bridge: ZaloSipBridge,
        private readonly handle: CallHandle,
    ) {
        super();
        this.finishedPromise = new Promise((r) => (this.resolveFinished = r));
    }

    get callId(): string {
        return this.handle.info.callId;
    }

    get status(): BridgeState {
        return this.state;
    }

    /** resolves once both sides are torn down */
    get finished(): Promise<void> {
        return this.finishedPromise;
    }

    /** @internal */
    async run(): Promise<void> {
        const opts = this.bridge.options;
        try {
            await this.bridge.start();
            const rtp = new RtpSession({
                localHost: opts.localHost,
                localPort: opts.localRtpPort ?? 0,
                payloadType: OPUS_PT,
                dtmfPayloadType: DTMF_PT,
            });
            this.rtp = rtp;
            rtp.on("error", (e) => this.bridge.emit("error", e, this.callId));
            rtp.on("dtmf", (ev, end) => this.bridge.emit("dtmf", this.callId, ev, end));
            await rtp.open();
        } catch (error) {
            this.bridge.emit("error", error, this.callId);
            await this.finish("error", String(error), { zalo: "decline" });
            return;
        }
        if (this.zaloEndRequested) {
            await this.finish("zalo_ended", "ended before dialing");
            return;
        }

        const sdp = buildOffer({ address: opts.localHost, port: this.rtp.localPort });
        let sip: SipCall;
        try {
            sip = this.bridge.ua.invite({ ...this.bridge.callOptions(this.handle.info), sdp });
        } catch (error) {
            this.bridge.emit("error", error, this.callId);
            await this.finish("error", String(error), { zalo: "decline" });
            return;
        }
        this.sip = sip;
        this.state = "dialing";
        this.bridge.emit("dialing", this.handle.info, sip.callId);

        const ringMs = opts.ringTimeoutMs ?? 30_000;
        if (ringMs > 0) {
            this.ringTimer = setTimeout(() => {
                if (this.state === "ended" || sip.state === "confirmed") return;
                void sip.hangup();
                void this.finish("pbx_timeout", "ring timeout", { zalo: "end" });
            }, ringMs);
            this.ringTimer.unref?.();
        }

        sip.on("progress", (status, reason, body) => {
            this.bridge.emit("progress", this.callId, status, reason);
            if (body && (opts.answerOn ?? "connected") === "early" && this.state === "dialing") {
                void this.answerZalo(body);
            }
        });
        sip.on("answered", (body) => {
            if (this.ringTimer) clearTimeout(this.ringTimer);
            if (this.state === "dialing") void this.answerZalo(body, true);
            else if (this.state !== "ended") this.applyAnswer(body, true); // early-answered: refresh
        });
        sip.on("reoffer", (body) => {
            if (this.state !== "ended") this.applyAnswer(body, false);
        });
        sip.on("failed", (status, reason) => {
            this.bridge.emit("failed", this.callId, status, reason);
            if (this.state === "ended") return;
            const why: BridgeEndReason = status === 408 ? "pbx_timeout" : "pbx_rejected";
            void this.finish(why, `${status} ${reason}`, { zalo: "end" });
        });
        sip.on("ended", (by, reason) => {
            if (by === "remote") void this.finish("pbx_hangup", reason, { zalo: "end" });
        });
    }

    /** The Zalo side ended (controller `ended`). Sends CANCEL or BYE. */
    async zaloEnded(reason: string): Promise<void> {
        this.zaloEndRequested = true;
        if (this.state === "ended") return this.finishedPromise;
        if (this.state === "starting") return this.finishedPromise; // run() sees the flag
        await this.finish("zalo_ended", reason, { zalo: "none" });
    }

    /** parse an SDP answer and point RTP at it; returns null (and logs) when unusable */
    private applyAnswer(body: string, emitAnswered: boolean): SdpAnswer | null {
        let answer: SdpAnswer;
        try {
            answer = parseAnswer(body);
        } catch (error) {
            this.bridge.emit("error", error, this.callId);
            return null;
        }
        if (answer.opusPt === null) return null;
        this.rtp?.setRemote(answer.address, answer.port, answer.opusPt, answer.dtmfPt);
        if (emitAnswered) this.bridge.emit("answered", this.callId, answer);
        return answer;
    }

    private async answerZalo(body: string, final = false) {
        this.state = "answering";
        const answer = this.applyAnswer(body, final);
        if (!answer) {
            await this.finish("codec_mismatch", "no usable opus in the SDP answer", { zalo: "end" });
            return;
        }
        this.zaloAnswered = true;
        try {
            await this.handle.accept();
        } catch (error) {
            this.bridge.emit("error", error, this.callId);
            await this.finish("media_error", String(error), { zalo: "end" });
            return;
        }
        if (this.state !== "answering") return; // ended meanwhile (controller `ended` → zaloEnded)
        const media = this.handle.media();
        if (!media) {
            await this.finish("media_error", "no media engine after accept", { zalo: "end" });
            return;
        }
        this.wire(media);
        this.state = "bridged";
        this.bridge.emit("bridged", this.callId);
    }

    private wire(media: MediaEngineLike) {
        const rtp = this.rtp;
        if (!rtp) return;
        // onAudio has no unsubscribe: gate on state
        media.onAudio((frame: AudioFrame) => {
            if (this.state === "bridged" || this.state === "answering") rtp.sendFrame(frame);
        });
        rtp.on("audio", (frame) => {
            if (this.state === "bridged") media.sendAudio(frame);
        });
    }

    private async finish(reason: BridgeEndReason, detail: string, opts: { zalo?: "decline" | "end" | "none" } = {}) {
        if (this.state === "ended") return;
        this.state = "ended";
        if (this.ringTimer) clearTimeout(this.ringTimer);

        // SIP side
        const sip = this.sip;
        const sipWork =
            sip && sip.state !== "terminated"
                ? sip.hangup().catch((e) => this.bridge.emit("error", e, this.callId))
                : null;

        // Zalo side
        const zalo = opts.zalo ?? "none";
        if (zalo !== "none") {
            try {
                if (this.zaloAnswered) await this.handle.hangup();
                else await this.handle.decline();
            } catch (error) {
                this.bridge.emit("error", error, this.callId);
            }
        }
        if (sipWork) await sipWork;
        const stats = this.rtp?.stats() ?? { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0, dropped: 0 };
        await this.rtp?.close().catch(() => {});
        this.bridge.emit("ended", this.callId, reason, detail, stats);
        this.emit("finished");
        this.resolveFinished();
    }
}
