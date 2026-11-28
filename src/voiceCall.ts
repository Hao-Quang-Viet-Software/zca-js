/**
 * Shared helpers for the voice/video call signaling APIs (`/api/voicecall/*`).
 *
 * Every call signal is a GET to the `voice_call` service with `params = AES(JSON, secretKey)` in the query.
 * Responses are usually `{ error_code, data: <AES string> }`, but some endpoints answer with plain data,
 * so both forms are accepted.
 *
 * Only signaling is implemented here. Audio/video (ZRTP relay over UDP, SRTP, Opus) needs a media engine,
 * e.g. the BSD-3 `zcall` engine of zalo-for-linux, fed with the data of the `call_event` listener event.
 */

import JSONBig from "json-bigint";
import { ZaloApiError } from "./Errors/ZaloApiError.js";
import type { ContextSession, ZPWServiceMap } from "./context.js";
import { decodeAES, encodeAES, makeURL, request } from "./utils.js";

const JSONBigStr = JSONBig({ storeAsString: true });

/** JSON.parse that keeps big integers as strings and returns plain objects */
const JSONSafe = { parse: (text: string) => JSON.parse(JSON.stringify(JSONBigStr.parse(text))) };

export const DEFAULT_VOICE_CALL_URL = "https://voicecall-wpa.chat.zalo.me";

/** `typeRequest` of `requestcall` */
export enum CallRequestType {
    Voice = 1,
    Video = 3,
}

/** `callType` of `cancel` and of call events */
export enum CallMediaType {
    Voice = 0,
    Video = 1,
}

/** `status` of `answer` */
export enum CallAnswerStatus {
    Accept = 0,
    Decline = 3,
}

/** Codec list Zalo clients send when they have not negotiated media yet */
export const EMPTY_CALL_CODEC = "[]\n";

export function voiceCallBaseURL(serviceMap: ZPWServiceMap | undefined): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const urls = (serviceMap as any)?.voice_call;
    if (Array.isArray(urls) && typeof urls[0] === "string" && urls[0].startsWith("https://")) return urls[0];
    return DEFAULT_VOICE_CALL_URL;
}

/**
 * JSON the way Zalo's native clients send nested call data: keys sorted, trailing newline (JsonCpp style).
 */
export function jsonCpp(value: unknown): string {
    const sort = (x: unknown): unknown =>
        Array.isArray(x)
            ? x.map(sort)
            : x && typeof x === "object"
              ? Object.fromEntries(
                    Object.keys(x as object)
                        .sort()
                        .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
                )
              : x;
    return JSON.stringify(sort(value)) + "\n";
}

/** Default and maximum number of people in a group call */
export const GROUP_CALL_MAX_USERS = 8;

/** Random call id in the range Zalo clients use (10 digits, fits in int32) */
export function newCallId(): number {
    return 1000000000 + Math.floor(Math.random() * (0x7fffffff - 1000000000));
}

export type VoiceCallResponse = Record<string, unknown>;

/** Parse a voicecall response body (exported for tests). */
export function parseVoiceCallResponse(secretKey: string, body: string): VoiceCallResponse {
    let json: { error_code?: number; error_message?: string; data?: unknown };
    try {
        json = JSONSafe.parse(body);
    } catch {
        throw new ZaloApiError("Invalid voicecall response");
    }
    if (json.error_code !== undefined && Number(json.error_code) !== 0) {
        throw new ZaloApiError(json.error_message || "Voicecall request failed", Number(json.error_code));
    }

    let data: unknown = json.data;
    if (typeof data === "string" && data.length > 0) {
        const decoded = decodeAES(secretKey, data);
        if (decoded) {
            try {
                data = JSONSafe.parse(decoded);
            } catch {
                data = decoded;
            }
        }
    }

    // decrypted envelope: { error_code, error_message, data }
    if (data && typeof data === "object" && "error_code" in data) {
        const inner = data as { error_code: number; error_message?: string; data?: unknown };
        if (Number(inner.error_code) !== 0) {
            throw new ZaloApiError(inner.error_message || "Voicecall request failed", Number(inner.error_code));
        }
        data = inner.data ?? {};
    }

    if (data && typeof data === "object") return data as VoiceCallResponse;
    return data === undefined || data === null || data === "" ? {} : { value: data };
}

/** Send one call signal. */
export async function sendVoiceCallSignal(
    ctx: ContextSession,
    serviceMap: ZPWServiceMap | undefined,
    path: string,
    params: Record<string, unknown>,
): Promise<VoiceCallResponse> {
    if (!ctx.options.enableVoiceCall) {
        throw new ZaloApiError("Voice call is disabled, set `enableVoiceCall: true` in the Zalo options");
    }
    if (!ctx.secretKey) throw new ZaloApiError("Secret key is not available");

    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) if (value !== undefined) clean[key] = value;

    const encrypted = encodeAES(ctx.secretKey, JSON.stringify(clean));
    if (!encrypted) throw new ZaloApiError("Failed to encrypt params");

    const url = makeURL(ctx, voiceCallBaseURL(serviceMap) + path, { params: encrypted });
    const response = await request(ctx, url, { method: "GET" });
    if (!response.ok) throw new ZaloApiError("Request failed with status code " + response.status);

    return parseVoiceCallResponse(ctx.secretKey, await response.text());
}
