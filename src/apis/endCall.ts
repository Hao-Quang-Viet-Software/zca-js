import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type EndCallResponse = VoiceCallResponse;

export const endCallFactory = apiFactory<EndCallResponse>()((api, ctx) => {
    /**
     * Hang up a connected call (`/api/voicecall/endcall`).
     *
     * @param userId the other party's user id
     * @param callId call id
     *
     * @throws {ZaloApiError}
     */
    return async function endCall(userId: string, callId: number | string) {
        if (!userId || !callId) throw new ZaloApiError("Missing userId or callId");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/endcall", {
            uidTo: userId,
            callId,
            status: 3,
            imei: ctx.imei,
        });
    };
});
