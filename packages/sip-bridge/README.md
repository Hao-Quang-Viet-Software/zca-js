# @hqv/zca-sip-bridge

Bridges a Zalo 1-1 call into the company PBX **hCall** (FreeSWITCH) as if it came in on a SIP trunk, so
agents / the voice AI answer it with the existing hCall stack. Opus passes through untouched (Zalo Opus
16 kHz mono 20 ms ↔ RTP Opus, RFC 7587); FreeSWITCH decodes with mod_opus. No transcoding here.

Our own code, MIT. No third-party SIP library: `node:dgram`, `node:crypto`, `node:events` only.

## Design

```
CallController (call-media)            ZaloSipBridge                         FreeSWITCH (hCall)
  incoming ───────────────────────►  INVITE + SDP offer ─────────────────►  public context
                                     From "<peer name>" <sip:zalo-<peerId>@domain>
                                     X-Zalo-Peer-Id, X-Zalo-Call-Id
                                     ◄── 100 / 180 / 183 ──────────────────
  accept() ◄──────── on 200 (or 18x+SDP with answerOn:"early") ◄── 200 OK + SDP answer, ACK ──►
  engine.onAudio ───── Opus frame ──► RTP PT 111, ts +960/frame ─────────►
  engine.sendAudio ◄── Opus frame ─── RTP (non-opus PT dropped) ◄─────────
  decline() ◄─────── 4xx-6xx (ACKed) / Timer B / ring timeout / no opus in answer
  hangup()  ◄─────── BYE from the PBX (200 OK)
  ended ────────────────────────────► CANCEL (not answered yet) or BYE
```

| file              | what                                                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `sip/message.ts`  | SIP parse/serialize: compact headers, folding, multiple Via, Content-Length in bytes, name-addr/URI/Via helpers  |
| `sip/digest.ts`   | Digest auth (RFC 2617 / 7616: MD5, MD5-sess, SHA-256; qop=auth or none)                                          |
| `sip/transport.ts`| injectable datagram transport, `UdpTransport`                                                                     |
| `sip/ua.ts`       | UAC: INVITE transaction (Timer A/B), ACK 2xx/non-2xx, 401/407 retry, CANCEL, BYE, answers BYE/re-INVITE/UPDATE/OPTIONS/INFO |
| `sdp.ts`          | offer `m=audio <port> RTP/AVP 111 101`, opus/48000/2 with 16 kHz fmtp, telephone-event; answer parser            |
| `rtp.ts`          | plain RTP: build/parse, 48 kHz Opus clock, seq/ssrc/marker, dup/late guard, symmetric RTP latch, RFC 4733 events  |
| `bridge.ts`       | `ZaloSipBridge`, `BridgedCall`, `captureMedia`                                                                   |
| `types.ts`        | structural copies of the call-media types used (no cross-package import)                                         |

Choices:

- **One SIP next hop.** Every request (also in-dialog) is sent to `pbx.host:port`; Request-URI follows the
  remote Contact and Route follows Record-Route. Fits a trunk peer; no DNS SRV, no TCP/TLS.
- **The controller creates the media engine** inside `accept()`, so the bridge finds it through
  `captureMedia(factory)` (wraps the `createMedia` you give the controller).
- **CANCEL waits for a provisional** (RFC 3261 §9.1). A 2xx that crosses our CANCEL is ACKed and BYE'd.
- **re-INVITE / UPDATE** from the PBX are answered with the original SDP (we never change media); the new
  remote address is applied to RTP.
- **No jitter buffer**: duplicates and late packets are dropped; the Opus decoder (FEC/PLC) downstream copes.
- **Peer name is untrusted** (Zalo profile): control characters stripped, quotes escaped; header values with
  CR/LF are refused (no header injection). The SIP user is `zalo-<peerId>` with only `[A-Za-z0-9._~-]`.

## Usage

```ts
import { CallController } from "@hqv/zca-call-media";
import { ZaloSipBridge, captureMedia } from "@hqv/zca-sip-bridge";

const media = captureMedia(() => new ZrtcMediaEngine(/* ... */));
const controller = new CallController({ signaling: api, createMedia: media.create, ringTimeoutMs: 45_000 });

const bridge = new ZaloSipBridge({
    pbx: { host: "10.0.0.10", port: 5080, transport: "udp" },
    localHost: "10.0.0.50", // must be reachable from FreeSWITCH (SIP + RTP)
    toUser: "zalo",
    domain: "hcall.local",
    ringTimeoutMs: 30_000, // keep below the controller's ring timeout
    // auth: { username, password },   // only if the PBX challenges (IP-auth trunk normally does not)
    // answerOn: "early",              // answer Zalo on 183+SDP (IVR / early media)
});
bridge.on("ended", (callId, reason, detail, stats) => log.info({ callId, reason, detail, stats }));
bridge.on("sip", ({ dir, message }) => log.debug(dir, message.kind === "request" ? message.method : message.status));
bridge.on("error", (e, callId) => log.warn({ callId, e }));
await bridge.start();
bridge.attach(controller, media.current);
```

Lower level, without a CallController: `bridge.bridgeCall({ info, accept, decline, hangup, media })` returns a
`BridgedCall`; call `zaloEnded(reason)` on it when the Zalo side ends.

Events: `dialing`, `progress`, `answered`, `bridged`, `failed`, `ended(callId, reason, detail, rtpStats)`,
`dtmf`, `sip` (every message in/out), `error`.

## Tests

`npm test` (from this folder): builds, then `node --test test/*.offline.mjs`. Loopback `127.0.0.1` only, no
network. A fake UAS (`test/fake-uas.mjs`) stands in for FreeSWITCH: 100→180→200→ACK→BYE, 407 → auth retry
(digest checked independently), 486 → ACK → decline, CANCEL before answer, remote BYE, re-INVITE/OPTIONS,
lost first INVITE (Timer A), Timer B, ring timeout, codec mismatch, early answer, plus RFC 2617 / RFC 7616
digest vectors, SDP and RTP math. End-to-end tests drive a fake CallController + fake MediaEngine and check
Opus frames both ways.

## hCall side: what FreeSWITCH would need

> **NOT APPLIED. Separate card.** Nothing in hOne / hCall / FreeSWITCH was changed by this package. The
> snippet below is a sketch for whoever does that card; check names (profile, context, tenant variable)
> against the live config first, and follow the deploy checklist (`fs_cli -x 'reloadxml'`, test call on staging).

Inbound by source IP, same pattern as the existing `zadarma-inbound-any-did` extension:

```xml
<!-- autoload_configs/acl.conf.xml: let the bridge host in without registration -->
<list name="zalo-bridge" default="deny">
  <node type="allow" cidr="10.0.0.50/32"/>
</list>

<!-- sip_profiles/external.xml (or the profile the trunks use), if not already covered:
     <param name="apply-inbound-acl" value="zalo-bridge"/>   (or add the node to the existing trunk ACL)
     inbound-codec-prefs must include OPUS, e.g. "OPUS,PCMA,PCMU"; mod_opus loaded -->

<!-- dialplan/public/zalo-bridge-inbound.xml -->
<extension name="zalo-bridge-inbound">
  <condition field="network_addr" expression="^10\.0\.0\.50$"/>
  <condition field="destination_number" expression="^zalo$">
    <action application="set" data="hcall_direction=inbound"/>
    <action application="set" data="hcall_tenant=TENANT_ID_HERE"/>
    <action application="set" data="hcall_source=zalo"/>
    <action application="set" data="zalo_peer_id=${sip_h_X-Zalo-Peer-Id}"/>
    <action application="set" data="zalo_call_id=${sip_h_X-Zalo-Call-Id}"/>
    <action application="export" data="nolocal:absolute_codec_string=OPUS"/>
    <action application="park"/>
  </condition>
</extension>
```

Caller ID arrives as `caller_id_name` = Zalo display name, `caller_id_number` = `zalo-<peerId>`. hCall's
routing after `park` (ESL / queue / AI agent) is unchanged.

## Not verified against the real PBX

- FreeSWITCH accepting our INVITE at all (ACL match, profile, `destination_number` = `zalo`, domain).
- Codec negotiation: that FreeSWITCH answers with opus (PT may differ; handled) and not PCMA/PCMU only
  (then we hang up with `codec_mismatch`); mod_opus fmtp handling of `maxplaybackrate=16000`; that
  `absolute_codec_string` is needed or not; actual audio quality end to end.
- Whether hCall bridges to agents / the voice AI on the parked channel without transcoding glitches.
- DTMF: we offer telephone-event 101 and emit received events (`dtmf`), but never send DTMF; Zalo has no
  DTMF path, so IVR menus that need key presses will not work from Zalo.
- NAT: none expected (internal network). `localHost` is used for Via/Contact/SDP; no STUN, no `received`
  /`rport` handling of our own address. If FreeSWITCH sits behind NAT, symmetric RTP latching helps only
  for media, not signaling.
- Symmetric RTP latches to the first opus packet's source from any address; fine on a trusted network,
  not hardened against RTP injection.
- re-INVITE with hold (`a=sendonly`/`inactive`), session timers, PRACK/100rel, 3xx redirects (treated as
  failures), forking (not expected from FreeSWITCH).
- Retransmission of our 200 to a re-INVITE when its ACK is lost (we only re-send on request retransmission).
- Long calls: RTP seq/timestamp wrap is handled in code and unit tests only.
- Interaction with the real `ZrtcMediaEngine` (frame timing / pacing of `onAudio`): the bridge forwards
  frames as they arrive, it does not pace them.
