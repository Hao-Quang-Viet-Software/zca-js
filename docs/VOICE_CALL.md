# Voice / video call signaling (experimental, fork Hao-Quang-Viet-Software)

Status: **signaling only, off by default, not yet tested against a live Zalo account.**
Audio/video needs a separate media engine (see "Media" below).

## Enable

```ts
const zalo = new Zalo({ enableVoiceCall: true /* default false */ });
const api = await zalo.login(credentials);
api.listener.start();
```

With the flag off, the listener drops `voip` controls and every call API throws
`ZaloApiError("Voice call is disabled ...")` without sending anything.

## Incoming call

Zalo sends call signaling as websocket controls (cmd 601) with `act_type: "voip"`.
Works with the normal Zalo Web login (`zpw_type` 30).

```ts
api.listener.on("call_event", async (e) => {
    if (e.act === CallEventAction.Request) {
        // e.callId, e.peerId (caller), e.peerName, e.isVideo, e.data.session, e.data.rtpAddress, e.params.zrtc_config
        await api.ringCall(e.peerId!, e.callId!);           // "ringing" on the caller's side
        // either decline...
        await api.declineCall(e.peerId!, e.callId!, String(e.data.session ?? ""));
        // ...or answer once a media engine has joined the relay with e.data.session:
        // await api.answerCall(e.peerId!, e.callId!, { session, rtpAddress, rtcpAddress, codec, extendData });
    }
    if (e.act === CallEventAction.EndCall || e.act === CallEventAction.Cancel) {
        // stop media
    }
});
```

`act` values: `request`, `ring_ring`, `answer`, `answer_ack`, `end_call`, `cancel`, `reject`, `busy`,
`onoff_camera`, `mute_audio`, `share_screen`, `group_*`.

## Outgoing call

```ts
const r = await api.requestCall(userId, { video: false });     // r.callId, media servers, session...
await api.sendCallRequest(userId, { callId: r.callId, session, rtpAddress, rtcpAddress, codec, extendData });
// on call_event "answer": await api.ackCallAnswer(userId, r.callId)
await api.cancelCall(userId, r.callId);   // before it connects
await api.endCall(userId, r.callId);      // after it connects
```

## APIs

| API | Endpoint (`voice_call` service, GET, `params = AES(JSON, secretKey)`) |
|---|---|
| `requestCall(userId, {callId?, video?, codec?})` | `/api/voicecall/requestcall` |
| `sendCallRequest(userId, {callId, session, rtpAddress, rtcpAddress, codec, extendData?})` | `/api/voicecall/request` |
| `ringCall(callerId, callId)` | `/api/voicecall/ringring` |
| `answerCall(callerId, callId, {session, rtpAddress, rtcpAddress, codec, extendData?})` | `/api/voicecall/answer` (status 0) |
| `declineCall(callerId, callId, session?)` | `/api/voicecall/answer` (status 3) |
| `ackCallAnswer(userId, callId)` | `/api/voicecall/answerack` |
| `cancelCall(userId, callId, video?)` | `/api/voicecall/cancel` |
| `endCall(userId, callId)` | `/api/voicecall/endcall` |

Requests go through `utils.request`, so `options.agent` / `options.polyfill` (proxy) apply.
Host: `zpwServiceMap.voice_call[0]`, fallback `https://voicecall-wpa.chat.zalo.me`.

## Media (not included)

Audio is Opus 16 kHz over SRTP (AES_CM_128_HMAC_SHA1_80, key material from the session id) via Zalo's
ZRTP relay over **UDP** (port 4200 for 1-1). An open-source engine exists:
`VN-Linux-Family/zalo-for-linux` `native/engines/zcall` (BSD-3-Clause) — it can be fed with the
`call_event` data and the `requestCall` response. UDP does not go through an HTTP proxy; plan the
network path (e.g. SOCKS5 UDP ASSOCIATE) before using it.

## Group calls

| API | Endpoint |
|---|---|
| `requestGroupCall(groupId, userIds, {callId?, groupName?, groupAvatar?, maxUsers?})` | `/api/voicecall/group/requestcall` (response: `hostCall`, session, servers) |
| `sendGroupCallRequest(groupId, userIds, {callId, hostCall, session, server?, video?, ...})` | `/api/voicecall/group/request` (members ring) |
| `ringGroupCall(callId, hostCall, session)` | `/api/voicecall/group/ringring` |
| `answerGroupCall(groupId, callId, hostCall, {session, video?})` | `/api/voicecall/group/answer` (status 0) |
| `declineGroupCall(groupId, callId, hostCall, {session, video?})` | `/api/voicecall/group/answer` (status 3) |
| `cancelGroupCall(groupId, callId, hostCall, video?)` | `/api/voicecall/group/cancel` |
| `endGroupCall(groupId, callId, hostCall, {video?, duration?})` | `/api/voicecall/group/endcall` |

Nested `data` / `partners` are sent as JsonCpp-style JSON strings (sorted keys, trailing newline), like Zalo's clients.

## Not yet

Group ping/broadcast/state/finish/join (needed only while media runs), hold, audio→video upgrade,
screen share, call log upload. Media: see `docs/CALL_MEDIA_DESIGN.md`. Live test plan: `docs/LIVE_TEST_CHECKLIST.md`.

## Sources

Protocol understood from: Zalo PC client 26.11.20 (read only), `cpfriend1721994/zalos` (MIT),
`VN-Linux-Family/zalo-for-linux` (BSD-3-Clause). No code copied from them; field names are protocol facts.
