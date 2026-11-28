# Live test checklist (cheapest → most expensive)

**Scope (anh Quyết, 28/11): only RECEIVING 1-1 voice calls.** Group and video are not built;
incoming video calls are declined at once (`video_unsupported`). Outgoing points are optional.

Everything below was built and tested **offline only** (loopback fakes). Run it in this order; stop at the
first failure, fix, re-run. Account: the "Ẩn danh" test account only; peer: the account anh Quyết names.
No item may be run without a GO bound to the reviewed script sha256.

Cost scale: **S0** no Zalo traffic · **S1** login + listen only · **S2** one ringing call (no media) ·
**S3** needs the UDP network path (#3811 option B/C) · **S4** needs the hCall PBX (separate card).

## Phase A — signaling PoC (`examples/call-poc/poc.mjs`, egress check + proxy-only guard)

| # | Cost | Check | Pass when |
|---|---|---|---|
| 1 | S1 | `voice_call` service present in `zpw_service_map_v3` after Web login (type 30) | `voiceCallBaseURL` resolves without the fallback |
| 2 | S1 | Listener stays up with `enableVoiceCall` (no close/ban codes) | `listening`, no `closed`/`disconnected` |
| 3 | S2 | Web session receives cmd 601 `act_type:"voip"` when the peer calls | `call_event act=request` logged (`incoming`) |
| 4 | S2 | `request` payload has `callId, uidN, uidFrom, uidTo, session, rtpAddress, params{Dname, extendData}` | logged shape matches `models/Call.ts` |
| 5 | S2 | Encrypted GET with `params` accepted; response `{error_code, data:<AES>}` or plain is parsed | `api_ok ringCall` |
| 6 | S2 | `ringringcall` shows "ringing" on the caller's phone | seen on the peer phone |
| 7 | S2 | `answer status:3` declines (also used for incoming video calls) | peer sees "declined"; `end`/`reject` event or none |
| 8 | S2 · optional | `requestcall` response carries `servers[].rtpaddr` + `sessId` | `api_ok requestCall` shape (`outgoing`) |
| 9 | S2 · optional | `request` (416) without `extendData` rings the peer | peer phone rings |
| 10 | S2 · optional | `cancel` stops the ringing | peer phone stops |

## Phase B — media on the UDP path (`packages/call-media`)

| # | Cost | Check | Pass when |
|---|---|---|---|
| 11 | S3 | Relay InitZRTP reply layout (result, callId, token, "ip|port") | engine `prepare()` returns a server + token |
| 12 | S3 | Zalo accepts our SRTP (key/salt from sessId) + ReqForward | peer hears test audio; we receive type-4 media |
| 13 | S3 | RTCP plain on 1-1 (no SRTCP), inbound only type 4 | no auth failures in `stats()` |
| 14 | S3 | Relay-only audio stays stable for the callee (**P2P is OFF**) | ≥ 2 min two-way audio without fading — biggest risk |
| 15 | S3 | NAT / IPv6 / hostname servers | works from the chosen B/C network |
| 16 | skip | Caller-side media (`start(peerRtpAddress)`) — controller is callee-only today | only if outgoing calls are in scope |

## Phase C — bridge into hCall (`packages/sip-bridge`, needs a separate card for the PBX config)

| # | Cost | Check | Pass when |
|---|---|---|---|
| 17 | S4 | FreeSWITCH answers Opus with our fmtp (else `codec_mismatch`) | 200 OK with opus in SDP |
| 18 | S4 | Dialplan snippet (README, not applied) routes to queue/agent and 9xxx Voice AI | agent popup / AI answers |
| 19 | S4 | No DTMF from Zalo; no hold/session timer/PRACK | IVR flows avoid key presses; long calls OK |

PoC run for the scope: `node poc.mjs incoming` (points 1–7, one call). Points 8–10 (`outgoing`) only if wanted.
P2P stays off unless point 14 fails.
