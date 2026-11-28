import type { CallEventLike, MediaNegotiation, MediaServer } from "./types.js";

/** Opus 16 kHz mono, 20 ms, payload type 112: the codec Zalo 1-1 calls use */
export const OPUS_CODEC = '[{"dynamicFptime":0,"frmPtime":20,"name":"opus/16000/1","payload":112}]\n';

/** Zalo drops call controls older than this; so do we */
export const STALE_CALL_EVENT_MS = 60_000;

/** JSON with sorted keys and a trailing newline, as Zalo's native clients send nested call data */
export function jsonCpp(value: unknown): string {
    const sort = (x: unknown): unknown =>
        Array.isArray(x)
            ? x.map(sort)
            : x && typeof x === "object"
              ? Object.fromEntries(
                    Object.keys(x as object)
                        .sort()
                        .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
                )
              : x;
    return JSON.stringify(sort(value)) + "\n";
}

export function isStaleCallEvent(event: CallEventLike, now = Date.now()): boolean {
    const ts = Number(event.data.ts);
    return Number.isFinite(ts) && ts > 0 && now - ts > STALE_CALL_EVENT_MS;
}

/**
 * Media data of an incoming 1-1 call (`call_event` with `act: "request"`).
 * The callee uses the caller's relay server (`data.rtpAddress`, same as `extendData.serverAddr[0]`).
 */
export function negotiationFromIncoming(event: CallEventLike): MediaNegotiation {
    if (event.act !== "request" || event.isGroup) throw new Error("not an incoming 1-1 call request");
    const d = event.data;
    const sessId = String(d.session ?? event.params.sessId ?? "");
    if (!event.callId || !sessId) throw new Error("incoming call without callId or session");

    const addrs = Array.isArray(event.extendData.serverAddr)
        ? (event.extendData.serverAddr as Record<string, unknown>[])
        : [];
    const first = addrs[0] ?? {};
    const server: MediaServer = {
        rtpaddr: String(d.rtpAddress ?? first.rtp ?? ""),
        rtcpaddr: String(d.rtcpAddress ?? first.rtcp ?? d.rtpAddress ?? ""),
        rtpIPv6: typeof first.rtpIPv6 === "string" ? first.rtpIPv6 : "",
        rtcpIPv6: typeof first.rtcpIPv6 === "string" ? first.rtcpIPv6 : "",
    };
    if (!server.rtpaddr) throw new Error("incoming call without a media server");

    return {
        role: "callee",
        callId: Number(event.callId),
        sessId,
        servers: [server],
        peerUid: Number(d.uidFrom) || 0,
        localUid: Number(d.uidTo) || 0,
        video: event.isVideo,
        config: (event.params.zrtc_config as Record<string, unknown>) ?? {},
        p2pCandidates: Array.isArray(event.extendData.p2p) ? event.extendData.p2p : [],
    };
}
