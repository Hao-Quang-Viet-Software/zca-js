import { EventEmitter } from "node:events";
import { isStaleCallEvent, jsonCpp, negotiationFromIncoming } from "./negotiation.js";
import type { CallEventLike, CallSignaling, MediaEngine, MediaNegotiation } from "./types.js";

export type CallState = "idle" | "ringing" | "connecting" | "connected" | "ended";

export type EndReason =
    | "declined" // we declined
    | "hangup" // we hung up
    | "remote_end" // the other party hung up
    | "remote_cancel" // the caller gave up before we answered
    | "remote_reject"
    | "busy"
    | "ring_timeout"
    | "media_error"
    | "signal_error"
    | "video_unsupported"; // video call declined (only 1-1 voice is supported)

export type IncomingCallInfo = {
    callId: string;
    peerId: string;
    peerName: string;
    avatar: string;
    video: boolean;
};

export type CallControllerOptions = {
    signaling: CallSignaling;
    /** creates one media engine per call (the engine may live in another process / network namespace) */
    createMedia: () => MediaEngine;
    /** decline automatically when nobody answers in time, default 45 s; 0 disables */
    ringTimeoutMs?: number;
    /** video calls are declined at once unless true (not supported), default false */
    acceptVideo?: boolean;
    /** allow answering with a silent engine (signaling tests only), default false */
    allowSilentAnswer?: boolean;
    now?: () => number;
};

interface CallControllerEvents {
    incoming: [info: IncomingCallInfo];
    state: [state: CallState, callId: string | null];
    connected: [callId: string];
    ended: [reason: EndReason, callId: string];
    error: [error: unknown];
}

type ActiveCall = {
    info: IncomingCallInfo;
    negotiation: MediaNegotiation;
    media: MediaEngine | null;
    ringTimer: ReturnType<typeof setTimeout> | null;
    /** the answer signal went out: hang up with endcall, otherwise decline */
    answered: boolean;
};

const REMOTE_END: Record<string, EndReason> = {
    end_call: "remote_end",
    cancel: "remote_cancel",
    reject: "remote_reject",
    busy: "busy",
};

/**
 * One 1-1 call at a time, callee side: incoming → ring → accept/decline → connected → ended.
 * Feed it every `call_event` of the zca-js listener.
 */
export class CallController extends EventEmitter<CallControllerEvents> {
    private readonly opts: Required<Omit<CallControllerOptions, "now">> & { now: () => number };
    private call: ActiveCall | null = null;
    private stateValue: CallState = "idle";
    private readonly endedIds = new Set<string>();

    constructor(options: CallControllerOptions) {
        super();
        this.opts = {
            ringTimeoutMs: 45_000,
            allowSilentAnswer: false,
            acceptVideo: false,
            now: () => Date.now(),
            ...options,
        };
    }

    get state(): CallState {
        return this.stateValue;
    }

    get current(): IncomingCallInfo | null {
        return this.call?.info ?? null;
    }

    /** Handle one `call_event`. Returns true when the event concerned this controller. */
    async handleEvent(event: CallEventLike): Promise<boolean> {
        if (event.isGroup) return false;
        const callId = event.callId;
        if (!callId) return false;

        if (event.act === "request") return this.onIncoming(event, callId);

        const reason = REMOTE_END[event.act];
        if (reason && this.call && this.call.info.callId === callId) {
            await this.finish(reason);
            return true;
        }
        return false;
    }

    /** Answer the ringing call. Needs a real media engine unless `allowSilentAnswer`. */
    async accept(): Promise<void> {
        const call = this.call;
        if (!call || this.stateValue !== "ringing") throw new Error("no ringing call");
        this.clearRingTimer(call);

        const media = this.opts.createMedia();
        if (media.silent && !this.opts.allowSilentAnswer) {
            throw new Error("refusing to answer with a silent media engine (the caller would hear nothing)");
        }
        call.media = media;
        this.setState("connecting");

        try {
            const prepared = await media.prepare(call.negotiation);
            await this.opts.signaling.answerCall(call.info.peerId, call.info.callId, {
                session: call.negotiation.sessId,
                rtpAddress: prepared.server.rtpaddr,
                rtcpAddress: prepared.server.rtcpaddr,
                codec: prepared.codec,
                extendData: prepared.extendData ? jsonCpp(prepared.extendData) : undefined,
            });
            call.answered = true;
            await media.start();
        } catch (error) {
            this.emit("error", error);
            await this.finish("media_error", { sendSignal: true });
            return;
        }
        if (this.call !== call) return; // ended meanwhile
        this.setState("connected");
        this.emit("connected", call.info.callId);
    }

    /** Decline the ringing call. */
    async decline(): Promise<void> {
        if (!this.call || this.stateValue !== "ringing") throw new Error("no ringing call");
        await this.finish("declined", { sendSignal: true });
    }

    /** Hang up (connected) or decline (ringing). */
    async hangup(): Promise<void> {
        if (!this.call) return;
        if (this.stateValue === "ringing") return this.decline();
        await this.finish("hangup", { sendSignal: true });
    }

    private async onIncoming(event: CallEventLike, callId: string): Promise<boolean> {
        if (this.endedIds.has(callId)) return false; // replayed request of a finished call
        if (isStaleCallEvent(event, this.opts.now())) return false;
        if (this.call) return false; // one call at a time; Zalo shows the caller as busy on its side
        if (!event.peerId) return false;

        let negotiation: MediaNegotiation;
        try {
            negotiation = negotiationFromIncoming(event);
        } catch (error) {
            this.emit("error", error);
            return false;
        }

        const info: IncomingCallInfo = {
            callId,
            peerId: event.peerId,
            peerName: event.peerName,
            avatar: event.avatar,
            video: event.isVideo,
        };
        const call: ActiveCall = { info, negotiation, media: null, ringTimer: null, answered: false };
        this.call = call;

        if (info.video && !this.opts.acceptVideo) {
            await this.finish("video_unsupported", { sendSignal: true });
            return true;
        }

        try {
            await this.opts.signaling.ringCall(info.peerId, callId);
        } catch (error) {
            this.emit("error", error);
            await this.finish("signal_error");
            return true;
        }
        if (this.call !== call) return true;

        this.setState("ringing");
        if (this.opts.ringTimeoutMs > 0) {
            call.ringTimer = setTimeout(() => {
                if (this.call === call && this.stateValue === "ringing") {
                    this.finish("ring_timeout", { sendSignal: true }).catch((e) => this.emit("error", e));
                }
            }, this.opts.ringTimeoutMs);
            call.ringTimer.unref?.();
        }
        this.emit("incoming", info);
        return true;
    }

    private async finish(reason: EndReason, { sendSignal = false } = {}): Promise<void> {
        const call = this.call;
        if (!call) return;
        this.call = null;
        this.clearRingTimer(call);
        this.remember(call.info.callId);

        if (sendSignal) {
            try {
                if (call.answered) await this.opts.signaling.endCall(call.info.peerId, call.info.callId);
                else await this.opts.signaling.declineCall(call.info.peerId, call.info.callId, call.negotiation.sessId);
            } catch (error) {
                this.emit("error", error);
            }
        }
        if (call.media) {
            try {
                await call.media.stop();
            } catch (error) {
                this.emit("error", error);
            }
        }
        this.setState("ended", call.info.callId);
        this.emit("ended", reason, call.info.callId);
        this.setState("idle", null);
    }

    private clearRingTimer(call: ActiveCall) {
        if (call.ringTimer) clearTimeout(call.ringTimer);
        call.ringTimer = null;
    }

    private remember(callId: string) {
        this.endedIds.add(callId);
        if (this.endedIds.size > 256) this.endedIds.delete(this.endedIds.values().next().value as string);
    }

    private setState(state: CallState, callId: string | null = this.call?.info.callId ?? null) {
        this.stateValue = state;
        this.emit("state", state, callId);
    }
}
