import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { CallAnswerStatus, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type AnswerCallOptions = {
    /** session id of the incoming call (`event.data.session`) */
    session: string;
    /** media server chosen by the media engine */
    rtpAddress: string;
    rtcpAddress: string;
    /** codec list (JSON string) */
    codec: string;
    /** media extension data (JSON string) built by the media engine; adds `subCommand: 3` */
    extendData?: string;
};

export type AnswerCallResponse = VoiceCallResponse;

export const answerCallFactory = apiFactory<AnswerCallResponse>()((api, ctx) => {
    /**
     * Accept an incoming 1-1 call (`/api/voicecall/answer`, status 0).
     * Audio only flows once a media engine joins the relay with the same session.
     *
     * @param callerId caller user id (`event.peerId`)
     * @param callId call id (`event.callId`)
     * @param options media data
     *
     * @throws {ZaloApiError}
     */
    return async function answerCall(callerId: string, callId: number | string, options: AnswerCallOptions) {
        if (!callerId || !callId) throw new ZaloApiError("Missing callerId or callId");
        if (!options?.session) throw new ZaloApiError("Missing session");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/answer", {
            callerId,
            callId,
            status: CallAnswerStatus.Accept,
            codec: options.codec ?? "",
            rtcpAddress: options.rtcpAddress,
            rtpAddress: options.rtpAddress,
            session_id: options.session,
            ...(options.extendData ? { extendData: options.extendData, subCommand: 3 } : {}),
        });
    };
});
