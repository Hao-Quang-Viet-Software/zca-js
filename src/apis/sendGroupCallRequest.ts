import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";
import {
    CallMediaType,
    GROUP_CALL_MAX_USERS,
    jsonCpp,
    sendVoiceCallSignal,
    type VoiceCallResponse,
} from "../voiceCall.js";

export type GroupCallServer = {
    rtpaddr?: string;
    rtcpaddr?: string;
    rtpaddrIPv6?: string;
    rtcpaddrIPv6?: string;
};

export type SendGroupCallRequestOptions = {
    callId: number | string;
    /** from the `requestGroupCall` response */
    hostCall: number | string;
    /** session id from the `requestGroupCall` response */
    session: string;
    /** media server picked by the media engine (from the `requestGroupCall` response) */
    server?: GroupCallServer;
    video?: boolean;
    groupName?: string;
    groupAvatar?: string;
    maxUsers?: number;
};

export type SendGroupCallRequestResponse = VoiceCallResponse;

export const sendGroupCallRequestFactory = apiFactory<SendGroupCallRequestResponse>()((api, ctx) => {
    /**
     * Step 2 of a group call (`/api/voicecall/group/request`): the invited members' devices ring.
     *
     * @param groupId group id
     * @param userIds members to ring (same as `requestGroupCall`)
     * @param options data from `requestGroupCall` and the media engine
     *
     * @throws {ZaloApiError}
     */
    return async function sendGroupCallRequest(
        groupId: string,
        userIds: string[],
        options: SendGroupCallRequestOptions,
    ) {
        if (!groupId) throw new ZaloApiError("Missing groupId");
        if (!options?.callId || !options.session) throw new ZaloApiError("Missing callId or session");
        const ids = [...new Set((userIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
        const srv = options.server ?? {};

        return sendVoiceCallSignal(ctx, api.zpwServiceMap, "/api/voicecall/group/request", {
            callId: options.callId,
            callType: options.video ? CallMediaType.Video : CallMediaType.Voice,
            data: jsonCpp({
                codec: "",
                data: jsonCpp({
                    groupAvatar: options.groupAvatar ?? "",
                    groupName: options.groupName ?? "",
                    hostCall: options.hostCall,
                    maxUsers: options.maxUsers ?? GROUP_CALL_MAX_USERS,
                    noiseId: ids,
                }),
                extendData: "",
                rtcpAddress: srv.rtcpaddr ?? "",
                rtcpAddressIPv6: srv.rtcpaddrIPv6 ?? "",
                rtpAddress: srv.rtpaddr ?? "",
                rtpAddressIPv6: srv.rtpaddrIPv6 ?? "",
            }),
            groupId,
            partners: jsonCpp(ids),
            session: options.session,
        });
    };
});
