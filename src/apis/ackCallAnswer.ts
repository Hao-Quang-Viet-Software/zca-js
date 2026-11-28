import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type AckCallAnswerResponse = VoiceCallResponse;

export const ackCallAnswerFactory = apiFactory<AckCallAnswerResponse>()((api, ctx) => {
    /**
     * Caller side: acknowledge that the callee answered (`/api/voicecall/answerack`).
     *
     * @param userId callee user id
     * @param callId call id
     *
     * @throws {ZaloApiError}
     */
    return async function ackCallAnswer(userId: string, callId: number | string) {
        if (!userId || !callId) throw new ZaloApiError("Missing userId or callId");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/answerack", {
            calleeId: userId,
            callId,
            status: 0,
            imei: ctx.imei,
        });
    };
});
