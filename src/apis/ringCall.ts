import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type RingCallResponse = VoiceCallResponse;

export const ringCallFactory = apiFactory<RingCallResponse>()((api, ctx) => {
    /**
     * Tell the caller that our device is ringing (`/api/voicecall/ringring`).
     * Send it right after receiving a `call_event` with `act: "request"`.
     *
     * @param callerId caller user id (`event.peerId`)
     * @param callId call id (`event.callId`)
     *
     * @throws {ZaloApiError}
     */
    return async function ringCall(callerId: string, callId: number | string) {
        if (!callerId || !callId) throw new ZaloApiError("Missing callerId or callId");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/ringring", {
            callerId,
            callId,
            status: 0,
            imei: ctx.imei,
        });
    };
});
