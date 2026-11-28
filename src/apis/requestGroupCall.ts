import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import { GROUP_CALL_MAX_USERS, jsonCpp, newCallId, sendVoiceCallSignal, type VoiceCallResponse } from "../voiceCall.js";

export type RequestGroupCallOptions = {
    /** call id, a random 10-digit id when omitted */
    callId?: number;
    groupName?: string;
    groupAvatar?: string;
    /** default 8 */
    maxUsers?: number;
};

export type RequestGroupCallResponse = VoiceCallResponse & {
    /** the call id used for this call */
    callId: number;
};

export const requestGroupCallFactory = apiFactory<RequestGroupCallResponse>()((api, ctx) => {
    /**
     * Step 1 of a group call (`/api/voicecall/group/requestcall`).
     * The response carries `hostCall`, the session and media servers needed by `sendGroupCallRequest`.
     *
     * @param groupId group id
     * @param userIds members to ring
     * @param options call options
     *
     * @throws {ZaloApiError}
     */
    return async function requestGroupCall(groupId: string, userIds: string[], options: RequestGroupCallOptions = {}) {
        if (!groupId) throw new ZaloApiError("Missing groupId");
        const ids = [...new Set((userIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
        if (ids.length == 0) throw new ZaloApiError("Missing userIds");
        const callId = options.callId ?? newCallId();

        const data = await sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/requestcall", {
            groupId,
            callId,
            typeRequest: 1,
            data: jsonCpp({
                extraData: "",
                groupAvatar: options.groupAvatar ?? "",
                groupId,
                groupName: options.groupName ?? "",
                maxUsers: options.maxUsers ?? GROUP_CALL_MAX_USERS,
                noiseId: jsonCpp(ids),
            }),
            partners: jsonCpp(ids),
        });

        return { ...data, callId } as RequestGroupCallResponse;
    };
});
