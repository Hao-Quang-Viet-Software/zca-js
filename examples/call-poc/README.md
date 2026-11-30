# Live signaling PoC (test account only)

**Do not run without a GO for the run** (manager reads `poc.mjs` + its sha256 first).
Account: the "Ẩn danh" test account (demo.hqv.biz). Peer: the account anh Quyết names.

## Run

```sh
npm ci                  # in this folder (proxy agents + node-fetch)
(cd ../.. && npx tsc)   # build the fork
POC_SECRET_FILE=/path/from/hcc-secret POC_PEER_PHONE=09xxxxxxxx POC_CONFIRM_FILE=/path/not-existing-yet node poc.mjs incoming   # or outgoing / both
```

Secret file (sent with `hcc file send --secret`, never pasted anywhere):
`PROXY_URL=socks5h://user:pass@host:port` (or `http://...`) and `EXPECTED_IP=<proxy egress IP>`.

What it does: egress check through the proxy → stop on mismatch/proxy error → QR login (opens `poc-qr.png`)
→ masked account name printed, waits ≤ 5 min for `yes` in `POC_CONFIRM_FILE` (else logout + stop)
→ listener with `enableVoiceCall` → **incoming**: wait 3 min for a call from the peer, `ringCall`,
5 s, `declineCall` → **outgoing**: `requestCall`, `sendCallRequest` with the relay from the response,
ring ~15 s, `cancelCall` → `logout`. Max 3 attempts (cap 5), ≥ 60 s apart; any Zalo error or socket
close stops the run. Only TCP to the proxy is allowed (guard on `net.Socket#connect`). Output: redacted
JSONL (`poc-*.jsonl`: ids hashed, strings replaced by length, JSON shapes kept).

Offline checks done: syntax; proxy unreachable (HTTP and SOCKS) → stops before login; direct
connection guard blocks a non-proxy target.

## Assumptions NOT yet verified against live Zalo (check in this order)

| # | Assumption | Where | How the PoC checks it |
|---|---|---|---|
| 1 | A Zalo **Web** session (zpw_type 30) receives `act_type:"voip"` controls on cmd 601 | listener | `call_event act=request` appears when the peer calls |
| 2 | `request` data has `callId, uidN, uidFrom, uidTo, session, rtpAddress, params{Dname, extendData}` | `models/Call.ts` | logged shape |
| 3 | `voice_call` is in `zpw_service_map_v3`; GET with `params` in the query is accepted | `voiceCall.ts` | `api_ok` for ringCall |
| 4 | `ringringcall` makes the caller's phone show "ringing" | `ringCall` | watch the peer phone |
| 5 | `answer` with `status:3` declines (peer sees "declined") | `declineCall` | watch the peer phone |
| 6 | Responses: `{error_code, data:<AES>}` or plain | `parseVoiceCallResponse` | `api_ok` shapes |
| 7 | `requestcall` response carries `servers[].rtpaddr` + `sessId` | `requestCall` | `api_ok requestCall` shape |
| 8 | `request` (signal 416) without `extendData` still rings the peer | `sendCallRequest` | peer phone rings |
| 9 | `cancel` stops the ringing | `cancelCall` | peer phone stops |
| 10 | Group: `group/*` payloads (JsonCpp strings) | group APIs | not in this PoC |
| 11 | Media: relay Init/token, SRTP key from sessId, Opus PT 112 | `packages/call-media` | needs UDP path (#3811), later |
