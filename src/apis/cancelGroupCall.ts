import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallMediaType, jsonCpp, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type CancelGroupCallResponse = VoiceCallResponse;

export const cancelGroupCallFactory = apiFactory<CancelGroupCallResponse>()((api, ctx) => {
    /**
     * Host side: cancel a group call before anyone joined (`/api/voicecall/group/cancel`).
     *
     * @param groupId group id
     * @param callId call id
     * @param hostCall from the `requestGroupCall` response
     * @param video `true` for a video call
     *
     * @throws {ZaloApiError}
     */
    return async function cancelGroupCall(
        groupId: string,
        callId: number | string,
        hostCall: number | string,
        video = false,
    ) {
        if (!groupId || !callId) throw new ZaloApiError("Missing groupId or callId");
        const callType = video ? CallMediaType.Video : CallMediaType.Voice;

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/cancel", {
            callId,
            data: jsonCpp({ callType, duration: 0, extraData: "", groupId }),
            hostCall,
        });
    };
});
