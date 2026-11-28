import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallMediaType, jsonCpp, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type EndGroupCallOptions = {
    video?: boolean;
    /** seconds in the call */
    duration?: number;
};

export type EndGroupCallResponse = VoiceCallResponse;

export const endGroupCallFactory = apiFactory<EndGroupCallResponse>()((api, ctx) => {
    /**
     * Leave a connected group call (`/api/voicecall/group/endcall`).
     *
     * @param groupId group id
     * @param callId call id
     * @param hostCall host of the call
     * @param options call type and duration
     *
     * @throws {ZaloApiError}
     */
    return async function endGroupCall(
        groupId: string,
        callId: number | string,
        hostCall: number | string,
        options: EndGroupCallOptions = {},
    ) {
        if (!groupId || !callId) throw new ZaloApiError("Missing groupId or callId");
        const callType = options.video ? CallMediaType.Video : CallMediaType.Voice;

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/endcall", {
            callId,
            data: jsonCpp({
                callType,
                duration: Math.max(0, Math.round(options.duration ?? 0)),
                extraData: "",
                groupId,
                status: 0,
            }),
            hostCall,
        });
    };
});
