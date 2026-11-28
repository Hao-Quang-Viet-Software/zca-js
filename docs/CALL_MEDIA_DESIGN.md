# Call media: design (`packages/call-media`, `packages/sip-bridge`)

Status: **offline only.** 1-1 audio transport ported and tested against loopback fakes; not yet run
against a live Zalo relay (needs the signaling PoC on the test account + the UDP path).

## Pieces

```
zca-js listener ── call_event ──▶ CallController ──▶ CallSignaling (zca-js call APIs, HTTP via proxy)
                                      │
                                      ▼ createMedia()
                                 MediaEngine  ◀──── separate process, own network path (UDP)
                                      │  Opus 20 ms frames
                                      ▼
                       bridge: WebRTC to the agent's browser (Opus as-is)
                               or PCM 16 kHz to STT → LLM → TTS (AI)
```

- `CallController` (done, tested offline): one 1-1 call at a time, callee side.
  `request` → `ringCall` → `incoming` event → `accept()` / `decline()` → `connected` → `ended`.
  Ignores stale (> 60 s), replayed, group and foreign-call events; auto-declines after `ringTimeoutMs`
  (45 s); a media failure before the answer signal declines instead of sending `endcall`;
  refuses to answer with a silent engine unless `allowSilentAnswer` (the caller would hear nothing).
- `negotiationFromIncoming(event)` (done): callee media data from the `request` event:
  caller's relay server (`data.rtpAddress` / `extendData.serverAddr[0]`), `session` (sessId),
  media uids (`uidFrom`, `uidTo`), `zrtc_config`, P2P candidates.
- `MediaEngine` interface (done): `prepare(negotiation) → {server, codec, extendData}`, `start()`,
  `sendAudio(opus)`, `onAudio(cb)`, `stop()`, `stats()`.
- `NullMediaEngine` (done): no socket, for signaling tests.
- `ZrtcMediaEngine` (src/zrtc, offline-tested against a fake relay on 127.0.0.1, not yet against a live relay): 1-1 audio over the ZRTP relay, SRTP, RTP PT 112; P2P off. Ported from zalo-for-linux (BSD-3, see packages/call-media/THIRD_PARTY_NOTICES.md).

## Real engine (ported from zalo-for-linux, BSD-3)

Port of zalo-for-linux `native/engines/zcall` (BSD-3-Clause, keep its copyright notice):
- ZRTP relay over **UDP**: InitZRTP (callId, peer uid, sessId) to the relay (port 4200 for 1-1,
  SFU 3000 for groups), server answers a u32 token, ping every 6 s, media packets `type + token + RTP`.
- SRTP AES_CM_128_HMAC_SHA1_80, master key + salt = first 30 bytes of the session id (RFC 3711 KDF).
- Opus 16 kHz mono, 20 ms, RTP PT 112, timestamp +320 per frame. P2P optional (start relay-only).
- `extendData` of the answer: callType, platform, srtpMode, serverAddr, p2p, capability flags
  (built by the engine, the controller only serializes it).

## Network (proxygate assessment, card #3811)

The company proxy has **no UDP** (SOCKS5 CONNECT only). Consequences:
- The media engine must be a **separate process** that can run where UDP is allowed;
  do not assume SOCKS5 UDP. The controller talks to it through the `MediaEngine` interface
  (in-process adapter now, IPC adapter later).
- Option B (preferred for production): each call account runs in a network namespace / container;
  ALL its traffic (HTTP/WS + UDP) leaves through one WireGuard tunnel → same public IP for TCP and UDP,
  fail-closed by routing.
- Option C (simplest for the PoC): a VM with a static IP, relay UDP bound to the same IP
  (datacenter IP).
- UDP destinations: Zalo relay :4200 / SFU :3000, IPs handed out per call (dynamic).

## Order of work

1. Signaling PoC on a **test** account (needs approval): receive `request` → `ringCall` →
   `declineCall`; then outgoing `requestCall` → `cancelCall`. No media needed.
2. Network path (B or C).
3. Run the engine against the live relay (checklist phase B), then the hCall SIP bridge (phase C, separate card for the PBX config).

## NOT verified live

See `docs/LIVE_TEST_CHECKLIST.md` (19 points, ordered cheapest → most expensive).
