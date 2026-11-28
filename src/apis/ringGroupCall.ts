import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { jsonCpp, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type RingGroupCallResponse = VoiceCallResponse;

export const ringGroupCallFactory = apiFactory<RingGroupCallResponse>()((api, ctx) => {
    /**
     * Tell the group call host that our device is ringing (`/api/voicecall/group/ringring`).
     *
     * @param callId call id (`event.callId`)
     * @param hostCall host of the call (`event.data.hostCall`)
     * @param session session id (`event.data.session`)
     *
     * @throws {ZaloApiError}
     */
    return async function ringGroupCall(callId: number | string, hostCall: number | string, session: string) {
        if (!callId || !session) throw new ZaloApiError("Missing callId or session");

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/ringring", {
            callId,
            data: jsonCpp({ callType: 1, extraData: "", status: 1 }),
            hostCall,
            session,
            status: 1,
        });
    };
});
