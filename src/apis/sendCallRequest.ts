import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type SendCallRequestOptions = {
    callId: number | string;
    /** session id from the `requestCall` response */
    session: string;
    rtpAddress: string;
    rtcpAddress: string;
    /** negotiated codec list (JSON string), e.g. `[{"dynamicFptime":0,"frmPtime":20,"name":"opus/16000/1","payload":112}]\n` */
    codec: string;
    /** media extension data (JSON string) built by the media engine; adds `subCommand: 3` */
    extendData?: string;
};

export type SendCallRequestResponse = VoiceCallResponse;

export const sendCallRequestFactory = apiFactory<SendCallRequestResponse>()((api, ctx) => {
    /**
     * Step 2 of an outgoing 1-1 call (`/api/voicecall/request`): proposes the media server/session,
     * after which the callee's device rings.
     *
     * @param userId callee user id
     * @param options media data from `requestCall` and the media engine
     *
     * @throws {ZaloApiError}
     */
    return async function sendCallRequest(userId: string, options: SendCallRequestOptions) {
        if (!userId) throw new ZaloApiError("Missing userId");
        if (!options?.callId || !options.session) throw new ZaloApiError("Missing callId or session");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/request", {
            calleeId: userId,
            rtcpAddress: options.rtcpAddress,
            rtpAddress: options.rtpAddress,
            codec: options.codec,
            session: options.session,
            callId: options.callId,
            imei: ctx.imei,
            ...(options.extendData ? { extendData: options.extendData, subCommand: 3 } : {}),
        });
    };
});
