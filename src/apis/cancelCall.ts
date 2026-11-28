import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallMediaType, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type CancelCallResponse = VoiceCallResponse;

export const cancelCallFactory = apiFactory<CancelCallResponse>()((api, ctx) => {
    /**
     * Cancel a call that is not connected yet (`/api/voicecall/cancel`).
     *
     * @param userId the other party's user id
     * @param callId call id
     * @param video `true` for a video call
     *
     * @throws {ZaloApiError}
     */
    return async function cancelCall(userId: string, callId: number | string, video = false) {
        if (!userId || !callId) throw new ZaloApiError("Missing userId or callId");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/cancel", {
            callerId: userId,
            callId,
            callType: video ? CallMediaType.Video : CallMediaType.Voice,
            status: 0,
            imei: ctx.imei,
        });
    };
});
