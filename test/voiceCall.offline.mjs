// Offline tests for the voice call signaling: no network, no Zalo account.
// Run after `npm run build` (or tsc): node --test test/voiceCall.offline.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { CookieJar } from "tough-cookie";

import { API } from "../dist/apis.js";
import { createContext } from "../dist/context.js";
import { decodeAES, encodeAES } from "../dist/utils.js";
import { initializeCallEvent, CallEventAction } from "../dist/models/Call.js";
import {
    DEFAULT_VOICE_CALL_URL,
    parseVoiceCallResponse,
    voiceCallBaseURL,
    newCallId,
    jsonCpp,
} from "../dist/voiceCall.js";

// 32-char base64 key, same format as zpw_enk
const SECRET = Buffer.from("0123456789abcdef").toString("base64");

// every other API reads zpwServiceMap.<service>[0] at construction time
const fullServiceMap = (overrides) =>
    new Proxy(overrides, { get: (t, k) => (k in t ? t[k] : ["https://unused.invalid"]), has: () => true });

function makeApi(
    responder,
    serviceMapOverrides = { voice_call: ["https://voicecall-wpa.chat.zalo.me"] },
    enabled = true,
) {
    const serviceMap = fullServiceMap(serviceMapOverrides ?? { voice_call: ["https://voicecall-wpa.chat.zalo.me"] });
    const ctx = createContext();
    ctx.cookie = new CookieJar();
    const calls = [];
    Object.assign(ctx, {
        secretKey: SECRET,
        imei: "imei-test",
        uid: "100",
        userAgent: "test-agent",
        language: "vi",
        zpwServiceMap: serviceMap,
        settings: {
            features: {
                socket: { retries: {}, close_and_retry_codes: [], rotate_error_codes: [], ping_interval: 60000 },
            },
            keepalive: {},
        },
    });
    ctx.options.logging = false;
    ctx.options.polyfill = async (url, options) => {
        const u = new URL(url);
        const params = JSON.parse(decodeAES(SECRET, u.searchParams.get("params")));
        calls.push({ url: u, method: options?.method, params });
        const body = responder
            ? responder(u, params)
            : { error_code: 0, data: encodeAES(SECRET, JSON.stringify({ error_code: 0, data: {} })) };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    ctx.options.enableVoiceCall = enabled;
    const api = new API(ctx, serviceMap, ["wss://ws.example.invalid/"]);
    return { api, calls };
}

test("initializeCallEvent parses an incoming call (string data, big ids kept exact)", () => {
    const rest = JSON.stringify({
        uidFrom: 123456789,
        uidTo: 987654321,
        session: "S".repeat(40),
        rtpAddress: "1.2.3.4:4200",
        rtcpAddress: "1.2.3.4:4200",
        params: JSON.stringify({
            Dname: "Khách A",
            avatar: "https://a/b.jpg",
            extendData: JSON.stringify({ callType: 1, serverAddr: [{ rtp: "1.2.3.4:4200" }] }),
        }),
    });
    // raw JSON text: the 19-digit id is a bare number, as Zalo may send it
    const data = '{"callId":1234567890,"uidN":7166459301234567890,' + rest.slice(1);
    const ev = initializeCallEvent({ act: "request", data });
    assert.equal(ev.act, CallEventAction.Request);
    assert.equal(ev.isIncoming, true);
    assert.equal(ev.isGroup, false);
    assert.equal(ev.callId, "1234567890");
    assert.equal(ev.peerId, "7166459301234567890");
    assert.equal(ev.peerName, "Khách A");
    assert.equal(ev.isVideo, true);
    assert.equal(ev.extendData.serverAddr[0].rtp, "1.2.3.4:4200");
    assert.equal(ev.data.session.length, 40);
});

test("initializeCallEvent tolerates object data, group acts and garbage", () => {
    assert.equal(initializeCallEvent({ act: "group_request", data: { callId: 5 } }).isGroup, true);
    assert.equal(initializeCallEvent({ act: "group_request", data: { callId: 5 } }).isIncoming, true);
    const end = initializeCallEvent({ act: "end_call", data: { callId: null, ts: 1 } });
    assert.equal(end.callId, null);
    assert.equal(end.isIncoming, false);
    const bad = initializeCallEvent({ act: "request", data: "{not json" });
    assert.deepEqual(bad.data, {});
    assert.equal(bad.peerName, "");
});

test("parseVoiceCallResponse: encrypted envelope, plain data, errors", () => {
    const enc = encodeAES(
        SECRET,
        JSON.stringify({ error_code: 0, data: { sessId: "abc", servers: [{ rtpaddr: "x:4200" }] } }),
    );
    assert.deepEqual(parseVoiceCallResponse(SECRET, JSON.stringify({ error_code: 0, data: enc })), {
        sessId: "abc",
        servers: [{ rtpaddr: "x:4200" }],
    });
    assert.deepEqual(parseVoiceCallResponse(SECRET, JSON.stringify({ error_code: 0, data: { ok: 1 } })), { ok: 1 });
    assert.deepEqual(parseVoiceCallResponse(SECRET, JSON.stringify({ error_code: 0 })), {});
    assert.throws(() => parseVoiceCallResponse(SECRET, JSON.stringify({ error_code: 114, error_message: "x" })), /x/);
    const innerErr = encodeAES(SECRET, JSON.stringify({ error_code: 7, error_message: "inner" }));
    assert.throws(() => parseVoiceCallResponse(SECRET, JSON.stringify({ error_code: 0, data: innerErr })), /inner/);
    assert.throws(() => parseVoiceCallResponse(SECRET, "<html>"), /Invalid voicecall response/);
});

test("voiceCallBaseURL falls back to the default host", () => {
    assert.equal(voiceCallBaseURL(undefined), DEFAULT_VOICE_CALL_URL);
    assert.equal(voiceCallBaseURL({ voice_call: ["https://vc2.example"] }), "https://vc2.example");
    assert.equal(voiceCallBaseURL({ voice_call: ["javascript:x"] }), DEFAULT_VOICE_CALL_URL);
    const id = newCallId();
    assert.ok(id >= 1000000000 && id <= 0x7fffffff);
});

test("requestCall sends GET requestcall with the right payload", async () => {
    const { api, calls } = makeApi(() => ({
        error_code: 0,
        data: encodeAES(SECRET, JSON.stringify({ error_code: 0, data: { sessId: "sess-1" } })),
    }));
    const res = await api.requestCall("u-callee", { callId: 1111111111, video: true });
    assert.equal(calls.length, 1);
    const { url, method, params } = calls[0];
    assert.equal(method, "GET");
    assert.equal(url.origin + url.pathname, "https://voicecall-wpa.chat.zalo.me/api/voicecall/requestcall");
    assert.equal(url.searchParams.get("zpw_type"), "30");
    assert.deepEqual(params, {
        calleeId: "u-callee",
        callId: 1111111111,
        codec: "[]\n",
        typeRequest: 3,
        imei: "imei-test",
    });
    assert.equal(res.callId, 1111111111);
    assert.equal(res.sessId, "sess-1");
});

test("incoming-call APIs: ringCall, answerCall, declineCall, endCall, cancelCall", async () => {
    const { api, calls } = makeApi();
    await api.ringCall("u-caller", 22);
    await api.answerCall("u-caller", 22, {
        session: "S",
        rtpAddress: "r",
        rtcpAddress: "rc",
        codec: "[]\n",
        extendData: "{}\n",
    });
    await api.declineCall("u-caller", 22, "S");
    await api.endCall("u-caller", 22);
    await api.cancelCall("u-caller", 22, true);
    await api.ackCallAnswer("u-callee", 22);
    await api.sendCallRequest("u-callee", { callId: 22, session: "S", rtpAddress: "r", rtcpAddress: "rc", codec: "c" });

    const byPath = Object.fromEntries(calls.map((c) => [c.url.pathname, c.params]));
    assert.deepEqual(byPath["/api/voicecall/ringring"], {
        callerId: "u-caller",
        callId: 22,
        status: 0,
        imei: "imei-test",
    });
    assert.deepEqual(calls[1].params, {
        callerId: "u-caller",
        callId: 22,
        status: 0,
        codec: "[]\n",
        rtcpAddress: "rc",
        rtpAddress: "r",
        session_id: "S",
        extendData: "{}\n",
        subCommand: 3,
    });
    assert.equal(calls[2].url.pathname, "/api/voicecall/answer");
    assert.equal(calls[2].params.status, 3);
    assert.deepEqual(byPath["/api/voicecall/endcall"], { uidTo: "u-caller", callId: 22, status: 3, imei: "imei-test" });
    assert.deepEqual(byPath["/api/voicecall/cancel"], {
        callerId: "u-caller",
        callId: 22,
        callType: 1,
        status: 0,
        imei: "imei-test",
    });
    assert.deepEqual(byPath["/api/voicecall/answerack"], {
        calleeId: "u-callee",
        callId: 22,
        status: 0,
        imei: "imei-test",
    });
    assert.equal(byPath["/api/voicecall/request"].subCommand, undefined, "no extendData -> no subCommand");
});

test("API errors surface as ZaloApiError and input is validated", async () => {
    const { api } = makeApi(() => ({ error_code: 1001, error_message: "call not allowed" }));
    await assert.rejects(api.ringCall("u", 1), /call not allowed/);
    await assert.rejects(api.endCall("", 1), /Missing/);
    await assert.rejects(api.answerCall("u", 1, {}), /Missing session/);
});

test("uses the voice_call service url from the login service map", async () => {
    const { api, calls } = makeApi(undefined, { voice_call: ["https://voicecall-wpa2.chat.zalo.me"] });
    await api.endCall("u", 1);
    assert.equal(calls[0].url.origin, "https://voicecall-wpa2.chat.zalo.me");
});

test("feature flag: call APIs refuse to run when enableVoiceCall is off (default)", async () => {
    const { api, calls } = makeApi(undefined, undefined, false);
    await assert.rejects(api.endCall("u", 1), /Voice call is disabled/);
    assert.equal(calls.length, 0, "nothing sent");
    assert.equal(createContext().options.enableVoiceCall, undefined, "off by default");
});

test("feature flag: listener emits call_event only when enabled", () => {
    const content = { act_type: "voip", act: "request", data: JSON.stringify({ callId: 9, uidN: "u1" }) };
    for (const enabled of [false, true]) {
        const { api } = makeApi(undefined, undefined, enabled);
        const got = [];
        api.listener.on("call_event", (e) => got.push(e));
        assert.equal(api.listener.handleVoipControl(content), enabled);
        assert.equal(got.length, enabled ? 1 : 0);
        if (enabled) {
            assert.equal(got[0].callId, "9");
            assert.equal(got[0].peerId, "u1");
            assert.equal(got[0].isIncoming, true);
        }
    }
});

test("jsonCpp sorts keys recursively and ends with a newline", () => {
    assert.equal(jsonCpp({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } }), '{"a":{"c":[{"y":2,"z":1}],"d":2},"b":1}\n');
    assert.equal(jsonCpp(["1", "2"]), '["1","2"]\n');
});

test("group call APIs build the expected payloads", async () => {
    const { api, calls } = makeApi((u) =>
        u.pathname.endsWith("/group/requestcall")
            ? { error_code: 0, data: encodeAES(SECRET, JSON.stringify({ error_code: 0, data: { hostCall: 77 } })) }
            : { error_code: 0, data: encodeAES(SECRET, JSON.stringify({ error_code: 0, data: {} })) },
    );
    const r = await api.requestGroupCall("g1", ["u1", "u2", "u1", " "], { callId: 1500000000, groupName: "Team" });
    assert.equal(r.callId, 1500000000);
    assert.equal(r.hostCall, 77);
    const req = calls[0].params;
    assert.equal(calls[0].url.pathname, "/api/voicecall/group/requestcall");
    assert.equal(req.partners, '["u1","u2"]\n', "deduplicated, blank dropped");
    assert.deepEqual(JSON.parse(req.data), {
        extraData: "",
        groupAvatar: "",
        groupId: "g1",
        groupName: "Team",
        maxUsers: 8,
        noiseId: '["u1","u2"]\n',
    });
    assert.equal(req.typeRequest, 1);

    await api.sendGroupCallRequest("g1", ["u1", "u2"], {
        callId: 1500000000,
        hostCall: 77,
        session: "S",
        server: { rtpaddr: "1.1.1.1:3000", rtcpaddr: "1.1.1.1:3000" },
    });
    const send = calls[1].params;
    assert.equal(calls[1].url.pathname, "/api/voicecall/group/request");
    assert.equal(send.session, "S");
    assert.equal(send.callType, 0);
    const outer = JSON.parse(send.data);
    assert.equal(outer.rtpAddress, "1.1.1.1:3000");
    assert.deepEqual(JSON.parse(outer.data), {
        groupAvatar: "",
        groupName: "",
        hostCall: 77,
        maxUsers: 8,
        noiseId: ["u1", "u2"],
    });

    await api.answerGroupCall("g1", 1500000000, 77, { session: "S" });
    await api.declineGroupCall("g1", 1500000000, 77, { session: "S", video: true });
    await api.ringGroupCall(1500000000, 77, "S");
    await api.cancelGroupCall("g1", 1500000000, 77);
    await api.endGroupCall("g1", 1500000000, 77, { duration: 12.4 });

    const [answer, decline, ring, cancel, end] = calls.slice(2).map((c) => [c.url.pathname, c.params]);
    assert.equal(answer[0], "/api/voicecall/group/answer");
    assert.equal(answer[1].status, 0);
    assert.deepEqual(JSON.parse(answer[1].data), { callType: 0, codec: "", extendData: "", groupId: "g1", status: 0 });
    assert.equal(decline[1].status, 3);
    assert.equal(JSON.parse(decline[1].data).callType, 1);
    assert.equal(ring[0], "/api/voicecall/group/ringring");
    assert.deepEqual(ring[1], {
        callId: 1500000000,
        data: '{"callType":1,"extraData":"","status":1}\n',
        hostCall: 77,
        session: "S",
        status: 1,
    });
    assert.equal(cancel[0], "/api/voicecall/group/cancel");
    assert.deepEqual(JSON.parse(cancel[1].data), { callType: 0, duration: 0, extraData: "", groupId: "g1" });
    assert.equal(end[0], "/api/voicecall/group/endcall");
    assert.equal(JSON.parse(end[1].data).duration, 12);

    await assert.rejects(api.requestGroupCall("g1", []), /Missing userIds/);
    await assert.rejects(api.answerGroupCall("g1", 1, 77, {}), /Missing session/);
});
