/**
 * Voice/video call signaling events.
 *
 * Zalo delivers call signaling as websocket controls (cmd 601) with `act_type: "voip"`.
 * Protocol notes: Zalo PC client 26.11.20, zalos (MIT) and zalo-for-linux zcall engine (BSD-3).
 */

import JSONBig from "json-bigint";

const JSONBigStr = JSONBig({ storeAsString: true });

/** JSON.parse that keeps big integers as strings and returns plain objects */
const JSONSafe = { parse: (text: string) => JSON.parse(JSON.stringify(JSONBigStr.parse(text))) };

export enum CallEventAction {
    /** someone is calling us (1-1) */
    Request = "request",
    /** the callee's device is ringing */
    RingRing = "ring_ring",
    /** the callee answered (or declined, see `data.status`) */
    Answer = "answer",
    AnswerAck = "answer_ack",
    EndCall = "end_call",
    Cancel = "cancel",
    Reject = "reject",
    Busy = "busy",
    OnOffCamera = "onoff_camera",
    MuteAudio = "mute_audio",
    ShareScreen = "share_screen",
    /** someone invites us to a group call */
    GroupRequest = "group_request",
    GroupAnswer = "group_answer",
}

export type TCallServerAddress = {
    rtp?: string;
    rtcp?: string;
    rtpIPv6?: string;
    rtcpIPv6?: string;
    [key: string]: unknown;
};

export type TCallExtendData = {
    /** 0 = voice, 1 = video */
    callType?: number;
    serverAddr?: TCallServerAddress[];
    p2p?: unknown[];
    [key: string]: unknown;
};

export type TCallParams = {
    /** caller display name */
    Dname?: string;
    avatar?: string;
    sessId?: string;
    zrtc_config?: Record<string, unknown>;
    extendData?: TCallExtendData;
    [key: string]: unknown;
};

/** Raw `data` of a voip control. Ids are kept as strings (they may not fit in a JS number). */
export type TCallEventData = {
    callId?: string;
    /** caller's Zalo user id */
    uidN?: string;
    /** caller's media uid */
    uidFrom?: string;
    /** our media uid */
    uidTo?: string;
    /** session id, also the SRTP master key material */
    session?: string;
    rtpAddress?: string;
    rtcpAddress?: string;
    /** answer status: 0 = accepted, other = declined/failed */
    status?: number;
    ts?: number | string;
    /** JSON string or object */
    params?: string | TCallParams;
    [key: string]: unknown;
};

export type CallEvent = {
    act: CallEventAction | string;
    /** raw data from Zalo */
    data: TCallEventData;
    callId: string | null;
    /** the other party's Zalo user id when Zalo provides it (`uidN`) */
    peerId: string | null;
    peerName: string;
    avatar: string;
    /** `true` for `request` / `group_request` */
    isIncoming: boolean;
    isGroup: boolean;
    isVideo: boolean;
    /** `data.params` parsed */
    params: TCallParams;
    /** `data.params.extendData` parsed */
    extendData: TCallExtendData;
};

function parseMaybeJson<T extends object>(value: unknown): T {
    if (value == null) return {} as T;
    if (typeof value === "string") {
        try {
            const parsed = JSONSafe.parse(value);
            return parsed && typeof parsed === "object" ? (parsed as T) : ({} as T);
        } catch {
            return {} as T;
        }
    }
    return typeof value === "object" ? (value as T) : ({} as T);
}

function idOf(value: unknown): string | null {
    if (value === null || value === undefined || value === "") return null;
    return String(value);
}

/**
 * Build a {@link CallEvent} from the `content` of a `voip` control.
 * `content.data` may be an object or a JSON string.
 */
export function initializeCallEvent(content: { act?: string; data?: unknown }): CallEvent {
    const data = parseMaybeJson<TCallEventData>(content.data);
    const params = parseMaybeJson<TCallParams>(data.params);
    const extendData = parseMaybeJson<TCallExtendData>(params.extendData);
    const act = String(content.act ?? "");

    return {
        act,
        data,
        callId: idOf(data.callId),
        peerId: idOf(data.uidN),
        peerName: typeof params.Dname === "string" ? params.Dname : "",
        avatar: typeof params.avatar === "string" ? params.avatar : "",
        isIncoming: act === CallEventAction.Request || act === CallEventAction.GroupRequest,
        isGroup: act.startsWith("group_"),
        isVideo: extendData.callType === 1,
        params,
        extendData,
    };
}
