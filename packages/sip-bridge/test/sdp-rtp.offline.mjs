// SDP offer/answer + RTP packet math. RtpSession sockets on 127.0.0.1 only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import {
    buildOffer,
    parseAnswer,
    buildRtpPacket,
    parseRtpPacket,
    rtpTimestampFor,
    opusTimestampStep,
    seqDelta,
    SequenceGuard,
    RtpSession,
} from "../dist/index.js";
import { answerSdp, sleep } from "./fake-uas.mjs";

test("SDP offer: opus/48000/2 PT 111 with 16 kHz fmtp, telephone-event 101, ptime 20", () => {
    const sdp = buildOffer({ address: "10.1.2.3", port: 40000, sessionId: 42 });
    const lines = sdp.trimEnd().split("\r\n");
    assert.ok(sdp.endsWith("\r\n"));
    assert.deepEqual(lines, [
        "v=0",
        "o=zca-bridge 42 42 IN IP4 10.1.2.3",
        "s=zalo-call",
        "c=IN IP4 10.1.2.3",
        "t=0 0",
        "m=audio 40000 RTP/AVP 111 101",
        "a=rtpmap:111 opus/48000/2",
        "a=fmtp:111 maxplaybackrate=16000;sprop-maxcapturerate=16000;stereo=0;useinbandfec=1",
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-16",
        "a=ptime:20",
        "a=sendrecv",
    ]);
    // our own offer parses as an answer too
    const p = parseAnswer(sdp);
    assert.equal(p.opusPt, 111);
    assert.equal(p.dtmfPt, 101);
});

test("SDP answer parsing: media-level c= wins, other PT for opus, ptime, direction", () => {
    const a = parseAnswer(answerSdp(30000));
    assert.deepEqual(
        { address: a.address, port: a.port, opusPt: a.opusPt, dtmfPt: a.dtmfPt, ptime: a.ptime, dir: a.direction },
        { address: "127.0.0.1", port: 30000, opusPt: 111, dtmfPt: 101, ptime: 20, dir: "sendrecv" },
    );
    const b = parseAnswer(
        [
            "v=0",
            "o=- 1 1 IN IP4 192.0.2.1",
            "s=-",
            "c=IN IP4 192.0.2.1",
            "t=0 0",
            "a=sendonly",
            "m=audio 16384 RTP/AVP 116 0",
            "c=IN IP4 192.0.2.9",
            "a=rtpmap:116 OPUS/48000/2",
            "a=rtpmap:0 PCMU/8000",
            "m=video 9 RTP/AVP 96",
            "c=IN IP4 192.0.2.10",
        ].join("\n"),
    );
    assert.equal(b.address, "192.0.2.9");
    assert.equal(b.opusPt, 116);
    assert.equal(b.dtmfPt, null);
    assert.equal(b.direction, "sendonly", "session-level direction applies");
    assert.deepEqual(b.payloads, [116, 0]);

    const pcmu = parseAnswer("v=0\r\nc=IN IP4 1.1.1.1\r\nm=audio 1000 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n");
    assert.equal(pcmu.opusPt, null, "no opus → caller must treat as codec mismatch");
    assert.throws(() => parseAnswer("v=0\r\nc=IN IP4 1.1.1.1\r\nm=audio 0 RTP/AVP 111\r\n"), /port 0/);
    assert.throws(() => parseAnswer("v=0\r\nc=IN IP4 1.1.1.1\r\n"), /no audio/);
    assert.throws(() => parseAnswer("v=0\r\nm=audio 1000 RTP/AVP 111\r\n"), /connection address/);
});

test("RTP timestamps: 48 kHz clock, +960 per 20 ms frame, wraps at 2^32", () => {
    assert.equal(opusTimestampStep(20), 960);
    assert.equal(opusTimestampStep(60), 2880);
    assert.equal(rtpTimestampFor(1000, 0), 1000);
    assert.equal(rtpTimestampFor(1000, 1), 1960);
    assert.equal(rtpTimestampFor(1000, 50), 1000 + 48000, "1 s of audio = 48000 ticks even for 16 kHz content");
    assert.equal(rtpTimestampFor(2 ** 32 - 960, 1), 0);
    assert.equal(rtpTimestampFor(2 ** 32 - 100, 1), 860);
});

test("RTP packet build/parse round trip, CSRC + extension + padding", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const buf = buildRtpPacket({
        payloadType: 111,
        marker: true,
        sequence: 65535,
        timestamp: 2 ** 32 - 1,
        ssrc: 0xdeadbeef,
        payload,
    });
    assert.equal(buf.length, 17);
    assert.equal(buf[0], 0x80);
    assert.equal(buf[1], 0x80 | 111);
    const p = parseRtpPacket(buf);
    assert.deepEqual(
        { ...p, payload: [...p.payload] },
        {
            payloadType: 111,
            marker: true,
            sequence: 65535,
            timestamp: 2 ** 32 - 1,
            ssrc: 0xdeadbeef,
            payload: [1, 2, 3, 4, 5],
        },
    );
    // V=2, P=1, X=1, CC=1
    const complex = Buffer.concat([
        Buffer.from([0xb1, 111, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3]),
        Buffer.from([0, 0, 0, 9]), // CSRC
        Buffer.from([0xbe, 0xde, 0, 1, 1, 2, 3, 4]), // extension, 1 word
        Buffer.from([9, 8, 7]), // payload
        Buffer.from([0, 0, 3]), // padding (3 bytes incl. count)
    ]);
    assert.deepEqual([...parseRtpPacket(complex).payload], [9, 8, 7]);
    assert.equal(parseRtpPacket(Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), null, "not v2");
    assert.equal(parseRtpPacket(Buffer.alloc(5)), null);
});

test("sequence guard: drops duplicates and late packets, handles wrap and SSRC change", () => {
    assert.equal(seqDelta(65535, 0), 1);
    assert.equal(seqDelta(0, 65535), -1);
    const g = new SequenceGuard();
    assert.equal(g.accept(1, 65534), true);
    assert.equal(g.accept(1, 65535), true);
    assert.equal(g.accept(1, 0), true, "wrap");
    assert.equal(g.accept(1, 0), false, "duplicate");
    assert.equal(g.accept(1, 65535), false, "late");
    assert.equal(g.accept(1, 3), true, "gap is fine");
    assert.equal(g.accept(2, 100), true, "new SSRC resets");
    assert.equal(g.accept(2, 99), false);
});

test("RtpSession on loopback: marker on first packet, +960 timestamps, drops non-opus PT, symmetric latch", async () => {
    const peer = createSocket("udp4");
    await new Promise((r) => peer.bind(0, "127.0.0.1", r));
    const peerPort = peer.address().port;
    const got = [];
    peer.on("message", (m) => got.push(parseRtpPacket(m)));

    const rtp = new RtpSession({ localHost: "127.0.0.1", payloadType: 111, dtmfPayloadType: 101 });
    await rtp.open();
    // SDP says a port nobody listens on: symmetric RTP must latch to the real source
    rtp.setRemote("127.0.0.1", 9, 111, 101);
    const rx = [];
    const dtmf = [];
    const latched = [];
    rtp.on("audio", (f) => rx.push([...f]));
    rtp.on("dtmf", (e, end) => dtmf.push([e, end]));
    rtp.on("latched", (a, p) => latched.push([a, p]));

    const send = (pt, seq, payload) =>
        peer.send(
            buildRtpPacket({
                payloadType: pt,
                marker: false,
                sequence: seq,
                timestamp: seq * 960,
                ssrc: 7,
                payload: new Uint8Array(payload),
            }),
            rtp.localPort,
            "127.0.0.1",
        );
    send(111, 10, [10]);
    send(0, 11, [99]); // PCMU: dropped
    send(111, 12, [12]);
    send(111, 12, [12]); // dup
    send(111, 11, [11]); // late
    send(101, 13, [5, 0x80, 0, 160]); // DTMF '5', end
    await sleep(80);
    assert.deepEqual(rx, [[10], [12]]);
    assert.deepEqual(dtmf, [[5, true]]);
    assert.deepEqual(latched, [["127.0.0.1", peerPort]]);

    for (let i = 0; i < 3; i++) rtp.sendFrame(new Uint8Array([i]));
    await sleep(80);
    assert.equal(got.length, 3);
    assert.deepEqual(
        got.map((p) => p.marker),
        [true, false, false],
    );
    assert.deepEqual(
        got.map((p) => p.payloadType),
        [111, 111, 111],
    );
    assert.equal((got[1].timestamp - got[0].timestamp) >>> 0, 960);
    assert.equal((got[2].timestamp - got[1].timestamp) >>> 0, 960);
    assert.equal((got[2].sequence - got[0].sequence) & 0xffff, 2);
    assert.equal(new Set(got.map((p) => p.ssrc)).size, 1);
    const st = rtp.stats();
    assert.equal(st.txPackets, 3);
    assert.equal(st.rxPackets, 3);
    assert.equal(st.dropped, 3);

    await rtp.close();
    await new Promise((r) => peer.close(r));
});
