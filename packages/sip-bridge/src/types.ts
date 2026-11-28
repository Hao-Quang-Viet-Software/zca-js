/**
 * Structural copies of the @hqv/zca-call-media shapes this package uses, so it does not depend on
 * that package's build. Keep in sync with packages/call-media/src/{types,controller}.ts.
 */

/** One encoded audio frame (Opus, 20 ms, payload only) */
export type AudioFrame = Uint8Array;

/** The part of `MediaEngine` the bridge needs */
export interface MediaEngineLike {
    /** audio towards the Zalo user */
    sendAudio(frame: AudioFrame): void;
    /** audio from the Zalo user */
    onAudio(listener: (frame: AudioFrame) => void): void;
}

/** `IncomingCallInfo` */
export type ZaloCallInfo = {
    callId: string;
    peerId: string;
    peerName: string;
    avatar?: string;
    video?: boolean;
};

/** The part of `CallController` the bridge needs */
export interface CallControllerLike {
    on(event: "incoming", listener: (info: ZaloCallInfo) => void): unknown;
    on(event: "ended", listener: (reason: string, callId: string) => void): unknown;
    off(event: "incoming", listener: (info: ZaloCallInfo) => void): unknown;
    off(event: "ended", listener: (reason: string, callId: string) => void): unknown;
    accept(): Promise<void>;
    decline(): Promise<void>;
    hangup(): Promise<void>;
}
