import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import {
    CallRequestType,
    EMPTY_CALL_CODEC,
    newCallId,
    sendVoiceCallSignal,
    type VoiceCallResponse,
} from "../voiceCall.js";

export type RequestCallOptions = {
    /** call id, a random 10-digit id when omitted */
    callId?: number;
    /** video call, default `false` */
    video?: boolean;
    /** codec list, default `"[]\n"` (negotiated later by `sendCallRequest`) */
    codec?: string;
};

export type RequestCallResponse = VoiceCallResponse & {
    /** the call id used for this call */
    callId: number;
};

export const requestCallFactory = apiFactory<RequestCallResponse>()((api, ctx) => {
    /**
     * Step 1 of an outgoing 1-1 call (`/api/voicecall/requestcall`).
     * The response carries the media servers, session id and zrtc config needed by a media engine,
     * which then calls `sendCallRequest`.
     *
     * @param userId callee user id
     * @param options call options
     *
     * @throws {ZaloApiError}
     */
    return async function requestCall(userId: string, options: RequestCallOptions = {}) {
        if (!userId) throw new ZaloApiError("Missing userId");
        const callId = options.callId ?? newCallId();

        const data = await sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/requestcall", {
            calleeId: userId,
            callId,
            codec: options.codec ?? EMPTY_CALL_CODEC,
            typeRequest: options.video ? CallRequestType.Video : CallRequestType.Voice,
            imei: ctx.imei,
        });

        return { ...data, callId } as RequestCallResponse;
    };
});
