import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallAnswerStatus, EMPTY_CALL_CODEC, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type DeclineCallResponse = VoiceCallResponse;

export const declineCallFactory = apiFactory<DeclineCallResponse>()((api, ctx) => {
    /**
     * Decline an incoming 1-1 call (`/api/voicecall/answer`, status 3).
     *
     * @param callerId caller user id (`event.peerId`)
     * @param callId call id (`event.callId`)
     * @param session session id of the incoming call (`event.data.session`)
     *
     * @throws {ZaloApiError}
     */
    return async function declineCall(callerId: string, callId: number | string, session = "") {
        if (!callerId || !callId) throw new ZaloApiError("Missing callerId or callId");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/answer", {
            callerId,
            callId,
            status: CallAnswerStatus.Decline,
            codec: EMPTY_CALL_CODEC,
            rtcpAddress: "",
            rtpAddress: "",
            session_id: session,
            extendData: "{}\n",
            subCommand: 3,
        });
    };
});
