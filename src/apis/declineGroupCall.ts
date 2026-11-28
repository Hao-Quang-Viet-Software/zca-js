import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallAnswerStatus, CallMediaType, jsonCpp, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type DeclineGroupCallOptions = {
    /** session id of the call (from the `call_event`) */
    session: string;
    video?: boolean;
};

export type DeclineGroupCallResponse = VoiceCallResponse;

export const declineGroupCallFactory = apiFactory<DeclineGroupCallResponse>()((api, ctx) => {
    /**
     * Decline a group call invitation (`/api/voicecall/group/answer`, status 3).
     *
     * @param groupId group id
     * @param callId call id (`event.callId`)
     * @param hostCall host of the call (`event.data.hostCall`)
     * @param options session and call type
     *
     * @throws {ZaloApiError}
     */
    return async function declineGroupCall(
        groupId: string,
        callId: number | string,
        hostCall: number | string,
        options: DeclineGroupCallOptions,
    ) {
        if (!groupId || !callId) throw new ZaloApiError("Missing groupId or callId");
        if (!options?.session) throw new ZaloApiError("Missing session");
        const callType = options.video ? CallMediaType.Video : CallMediaType.Voice;
        const status = CallAnswerStatus.Decline;

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/answer", {
            callId,
            data: jsonCpp({ callType, codec: "", extendData: "", groupId, status }),
            hostCall,
            session: options.session,
            status,
        });
    };
});
