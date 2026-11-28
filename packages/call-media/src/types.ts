/**
 * Shapes shared by the call controller and media engines.
 *
 * Structural copies of the zca-js fork types (CallEvent, call APIs) so this package
 * does not depend on a specific build of zca-js.
 */

/** Subset of zca-js `CallEvent` used here */
export type CallEventLike = {
    act: string;
    data: Record<string, unknown>;
    callId: string | null;
    peerId: string | null;
    peerName: string;
    avatar: string;
    isIncoming: boolean;
    isGroup: boolean;
    isVideo: boolean;
    params: Record<string, unknown>;
    extendData: Record<string, unknown>;
};

/** Subset of the zca-js call APIs used by the controller */
export interface CallSignaling {
    ringCall(callerId: string, callId: number | string): Promise<unknown>;
    answerCall(
        callerId: string,
        callId: number | string,
        options: { session: string; rtpAddress: string; rtcpAddress: string; codec: string; extendData?: string },
    ): Promise<unknown>;
    declineCall(callerId: string, callId: number | string, session?: string): Promise<unknown>;
    endCall(userId: string, callId: number | string): Promise<unknown>;
}

export type MediaServer = {
    /** "ip:port" */
    rtpaddr: string;
    rtcpaddr: string;
    rtpIPv6?: string;
    rtcpIPv6?: string;
};

/** Everything a media engine needs to join a 1-1 call */
export type MediaNegotiation = {
    role: "caller" | "callee";
    callId: number;
    /** session id; SRTP key material for 1-1 calls */
    sessId: string;
    /** relay servers to try (the callee uses the caller's server) */
    servers: MediaServer[];
    /** media uid of the other party */
    peerUid: number;
    /** our media uid */
    localUid: number;
    video: boolean;
    /** zrtc_config from Zalo (srtpMode, bitrate hints...) */
    config: Record<string, unknown>;
    /** the other party's P2P candidates */
    p2pCandidates: unknown[];
};

/** What the engine hands back before we answer */
export type PreparedMedia = {
    server: MediaServer;
    /** codec list (JSON string) for the answer signal */
    codec: string;
    /** extendData object for the answer signal (serialized JsonCpp-style by the controller) */
    extendData?: Record<string, unknown>;
};

export type MediaStats = { rxPackets: number; txPackets: number; rxBytes: number; txBytes: number };

/** One encoded audio frame (Opus, 20 ms) */
export type AudioFrame = Uint8Array;

export interface MediaEngine {
    /** `true` when the engine moves no audio (signaling tests) */
    readonly silent: boolean;
    /** reach a relay server and get the data the answer signal needs */
    prepare(negotiation: MediaNegotiation): Promise<PreparedMedia>;
    /** start sending/receiving */
    start(): Promise<void>;
    /** audio from our side (agent mic / TTS), Opus */
    sendAudio(frame: AudioFrame): void;
    /** audio from the other party, Opus */
    onAudio(listener: (frame: AudioFrame) => void): void;
    stop(): Promise<void>;
    stats(): MediaStats;
}
