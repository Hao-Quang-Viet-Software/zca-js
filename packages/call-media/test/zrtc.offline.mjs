// Offline tests of the ZRTP relay transport: RFC 3711 vectors, packet layouts, and a fake relay
// on 127.0.0.1 (real dgram, loopback only). No Zalo server, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { CallController, OPUS_CODEC, ZrtcMediaEngine, zrtc } from "../dist/index.js";

const {
    aesCmKeystream,
    kdf,
    sessionKeys,
    masterFromSessId,
    protectRtp,
    unprotectRtp,
    SrtpSender,
    SrtpReceiver,
    buildAudioRtpHeader,
    parseRtpHeader,
    AudioRtpSequencer,
    buildInitZrtpPacket,
    buildPingPacket,
    buildEndCallPacket,
    buildReqForwardPacket,
    reqForwardStatus,
    wrapMediaPacket,
    unwrapPacket,
    buildControlHeader,
    RelayClient,
    endCallIsPeer,
    parseHostPort,
    MSG_TYPES,
    COMMANDS,
} = zrtc;

const hex = (s) => Buffer.from(s.replace(/\s+/g, ""), "hex");
const SESS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-session";
const LOCAL_UID = 0x11223344;
const PEER_UID = 0x55667788;
const CALL_ID = 1_234_567_890;

// ---------- SRTP: RFC 3711 Appendix B ----------

test("RFC 3711 B.2 AES-CM keystream", () => {
    const key = hex("2B7E151628AED2A6ABF7158809CF4F3C");
    const iv = hex("F0F1F2F3F4F5F6F7F8F9FAFBFCFD0000");
    const ks = aesCmKeystream(key, iv, 0xff02 * 16);
    assert.equal(
        ks.subarray(0, 48).toString("hex"),
        "e03ead0935c95e80e166b16dd92b4eb4" + "d23513162b02d0f72a43a2fe4a5f97ab" + "41e95b3bb0a2e8dd477901e4fca894c0",
    );
    assert.equal(
        ks.subarray(0xfeff * 16).toString("hex"),
        "ec8cdf7398607cb0f2d21675ea9ea1e4" + "362b7c3c6773516318a077d7fc5073ae" + "6a2cc3787889374fbeb4c81b17ba6c44",
    );
});

test("RFC 3711 B.3 key derivation", () => {
    const mk = hex("E1F97A0D3E018BE0D64FA32C06DE4139");
    const ms = hex("0EC675AD498AFEEBB6960B3AABE6");
    assert.equal(kdf(mk, ms, 0x00, 16).toString("hex"), "c61e7a93744f39ee10734afe3ff7a087");
    assert.equal(kdf(mk, ms, 0x02, 14).toString("hex"), "30cbbc08863d8c85d49db34a9ae1");
    assert.equal(
        kdf(mk, ms, 0x01, 94).toString("hex"),
        (
            "CEBE321F6FF7716B6FD4AB49AF256A15 6D38BAA48F0A0ACF3C34E2359E6CDBCE E049646C43D9327AD175578EF7227098" +
            "6371C10C9A369AC2F94A8C5FBCDDDC25 6D6E919A48B610EF17C2041E47403576 6B68642C59BBFC2F34DB60DBDFB2"
        )
            .replace(/\s+/g, "")
            .toLowerCase(),
    );
    // sessionKeys = the same KDF over the 30-byte master
    const keys = sessionKeys(Buffer.concat([mk, ms]));
    assert.equal(keys.enc.toString("hex"), "c61e7a93744f39ee10734afe3ff7a087");
    assert.equal(keys.salt.toString("hex"), "30cbbc08863d8c85d49db34a9ae1");
    assert.equal(keys.auth.toString("hex"), "cebe321f6ff7716b6fd4ab49af256a156d38baa4");
});

test("master key+salt = first 30 bytes of the session id", () => {
    assert.equal(masterFromSessId(SESS).toString("utf8"), SESS.slice(0, 30));
    assert.throws(() => masterFromSessId("short"), /shorter than 30/);
});

const keys = sessionKeys(masterFromSessId(SESS));
const hdr = (seq, ssrc = LOCAL_UID) => buildAudioRtpHeader({ seq, ts: 1000 + seq * 320, ssrc, twSeq: seq });

test("SRTP protect/unprotect round trip, 10-byte tag, header in clear", () => {
    const opus = Buffer.from("opus-frame-payload-0123456789");
    const pkt = protectRtp(hdr(77), opus, keys, 0);
    assert.equal(pkt.length, 20 + opus.length + 10);
    assert.deepEqual(pkt.subarray(0, 20), hdr(77));
    assert.notDeepEqual(pkt.subarray(20, 20 + opus.length), opus);
    const got = unprotectRtp(pkt, keys, 0);
    assert.ok(got);
    assert.equal(got.seq, 77);
    assert.equal(got.ssrc, LOCAL_UID);
    assert.deepEqual(got.payload, opus);
});

test("SRTP detects tag, payload, header and ROC tampering", () => {
    const pkt = protectRtp(hdr(5), Buffer.from("hello opus"), keys, 0);
    for (const i of [pkt.length - 1, 25, 3, 17]) {
        const bad = Buffer.from(pkt);
        bad[i] ^= 0x01;
        assert.equal(unprotectRtp(bad, keys, 0), null, `byte ${i}`);
    }
    assert.equal(unprotectRtp(pkt, keys, 1), null, "wrong ROC");
    const other = sessionKeys(masterFromSessId("X".repeat(30)));
    assert.equal(unprotectRtp(pkt, other, 0), null, "wrong key");
});

test("SRTP sender rollover and receiver ROC estimate across 0xffff -> 0", () => {
    const tx = new SrtpSender(keys);
    const rx = new SrtpReceiver(keys);
    const seqs = [0xfffd, 0xfffe, 0xffff, 0, 1, 2];
    for (const seq of seqs) {
        const pkt = tx.protect(hdr(seq), Buffer.from([seq & 0xff, 1, 2, 3]));
        const res = rx.unprotect(pkt);
        assert.ok(res.ok, `seq ${seq}`);
        assert.equal(res.roc, seq >= 0xfffd ? 0 : 1);
        assert.equal(res.packet.payload[0], seq & 0xff);
    }
    assert.equal(tx.rolloverCounter, 1);
    // a late packet from before the wrap still decrypts with ROC 0
    const late = protectRtp(hdr(0xfffc), Buffer.from([9]), keys, 0);
    const res = rx.unprotect(late);
    assert.ok(res.ok);
    assert.equal(res.roc, 0);
});

test("SRTP replay window: duplicate rejected, reordered accepted, too old rejected", () => {
    const rx = new SrtpReceiver(keys, { window: 64, resetGap: 0 });
    const p = (seq) => protectRtp(hdr(seq), Buffer.from([1, 2, 3]), keys, 0);
    assert.ok(rx.unprotect(p(100)).ok);
    assert.equal(rx.unprotect(p(100)).reason, "replay");
    assert.ok(rx.unprotect(p(102)).ok);
    assert.ok(rx.unprotect(p(101)).ok, "reordered inside the window");
    assert.equal(rx.unprotect(p(101)).reason, "replay");
    assert.ok(rx.unprotect(p(300)).ok);
    assert.equal(rx.unprotect(p(200)).reason, "old");
    const bad = p(301);
    bad[bad.length - 1] ^= 0xff;
    assert.equal(rx.unprotect(bad).reason, "auth");
});

test("SRTP receiver resyncs when the peer resets its sequence far back (resetGap)", () => {
    const rx = new SrtpReceiver(keys, { window: 64, resetGap: 1000 });
    const p = (seq) => protectRtp(hdr(seq), Buffer.from([1]), keys, 0);
    assert.ok(rx.unprotect(p(30000)).ok);
    assert.equal(rx.unprotect(p(29900)).reason, "old");
    assert.ok(rx.unprotect(p(10)).ok, "reset");
    assert.ok(rx.unprotect(p(11)).ok);
    assert.equal(rx.unprotect(p(10)).reason, "replay");
});

// ---------- RTP ----------

test("RTP audio header layout: 90 70 seq ts ssrc be de 00 01 51 tw 00", () => {
    const h = buildAudioRtpHeader({ seq: 0x1234, ts: 0xa0b0c0d0, ssrc: LOCAL_UID, twSeq: 0x0102 });
    assert.equal(h.toString("hex"), "9070" + "1234" + "a0b0c0d0" + "11223344" + "bede0001" + "51010200");
    const p = parseRtpHeader(h);
    assert.equal(p.pt, 112);
    assert.equal(p.seq, 0x1234);
    assert.equal(p.ts, 0xa0b0c0d0);
    assert.equal(p.ssrc, LOCAL_UID);
    assert.equal(p.twSeq, 0x0102);
    assert.equal(p.headerLength, 20);
    assert.equal(p.extProfile, 0xbede);
});

test("RTP parse: CSRC + longer extension, no extension", () => {
    // CC=1, X=1, ext 2 words with id 2 (1 byte) and id 5 (2 bytes) + padding
    const h = hex("9170 0001 00000010 00000020 00000030 bede0002 2040 510007 000000");
    const p = parseRtpHeader(Buffer.concat([h, Buffer.from([0xaa])]));
    assert.deepEqual(p.csrcs, [0x30]);
    assert.equal(p.headerLength, 12 + 4 + 4 + 8);
    assert.equal(p.twSeq, 7);
    assert.deepEqual([...p.extensions.get(2)], [0x40]);
    const plain = parseRtpHeader(hex("80700001000000100000002099"));
    assert.equal(plain.extProfile, null);
    assert.equal(plain.headerLength, 12);
    assert.equal(parseRtpHeader(hex("9070000100000010000000200000")), null, "truncated extension");
});

test("RTP sequencer: seq +1, ts +320, twSeq from 1, wraps", () => {
    const s = new AudioRtpSequencer(LOCAL_UID, () => 0.99999);
    s.seq = 0xffff;
    const a = parseRtpHeader(s.next());
    const b = parseRtpHeader(s.next());
    assert.equal(a.seq, 0xffff);
    assert.equal(b.seq, 0);
    assert.equal((b.ts - a.ts) >>> 0, 320);
    assert.equal(a.twSeq, 1);
    assert.equal(b.twSeq, 2);
});

// ---------- ZRTP packets (fixtures written from the reference layouts) ----------

const UID_LE = "44332211";
const CALL_LE = "d2029649"; // 1234567890 = 0x499602d2

test("InitZRTP caller / callee layout", () => {
    const caller = buildInitZrtpPacket({
        role: "caller",
        uid: LOCAL_UID,
        peerUid: PEER_UID,
        callId: CALL_ID,
        sessId: "abc",
    });
    assert.equal(
        caller.toString("hex"),
        "01" +
            "7e" +
            "00000000" +
            "00000000" +
            UID_LE +
            "00000000" +
            "0b00" +
            "02" +
            CALL_LE +
            "88776655" +
            "0300" +
            "616263",
    );
    const callee = buildInitZrtpPacket({
        role: "callee",
        uid: LOCAL_UID,
        peerUid: PEER_UID,
        callId: CALL_ID,
        sessId: "abc",
    });
    assert.equal(callee.readUInt16LE(18), 12);
    assert.equal(callee.length, caller.length);
    // reference sizes: 154-byte session -> 185 B caller (21 + 4 + 4 + 2 + 154)
    assert.equal(buildInitZrtpPacket({ role: "caller", sessId: "s".repeat(154) }).length, 185);
    // non-empty extra appended as u16str
    const extra = buildInitZrtpPacket({ role: "caller", sessId: "ab", extra: Buffer.from([9, 8]) });
    assert.equal(extra.subarray(-4).toString("hex"), "02000908");
    const back = unwrapPacket(caller);
    assert.equal(back.cmd, COMMANDS.INIT_CALL_CALLER);
    assert.equal(back.callId, CALL_ID);
    assert.equal(back.peerUid, PEER_UID);
    assert.equal(back.uid, LOCAL_UID);
    assert.equal(back.sessId.toString(), "abc");
});

test("Ping / EndCall / ReqForward layouts", () => {
    const token = 0xdeadbeef;
    assert.equal(
        buildPingPacket({ uid: LOCAL_UID, token, sessId: "xy" }).toString("hex"),
        "01" + "01" + "00000000" + "00000000" + UID_LE + "efbeadde" + "0200" + "01" + "0200" + "7879",
    );
    assert.equal(
        buildEndCallPacket({ uid: LOCAL_UID, token, callId: CALL_ID }).toString("hex"),
        "01" + "7e" + "00000000" + "00000000" + UID_LE + "efbeadde" + "0300" + "00" + CALL_LE,
    );
    assert.equal(
        buildReqForwardPacket({ uid: LOCAL_UID, token, seq: 5, subCmd: 10, payload: reqForwardStatus(49) }).toString(
            "hex",
        ),
        "01" +
            "01" +
            "00000000" +
            "05000000" +
            UID_LE +
            "efbeadde" +
            "2000" +
            "0a" +
            "14000000" +
            "00000000" +
            "01000000" +
            "01000000" +
            "31000000" +
            "00000000",
    );
    const ping = unwrapPacket(buildPingPacket({ uid: 1, token: 2, sessId: "xy" }));
    assert.equal(ping.sessId.toString(), "xy");
    const end = unwrapPacket(buildEndCallPacket({ uid: 1, token: 2, callId: 77 }));
    assert.equal(end.callId, 77);
});

test("media framing: type 3 + token LE + RTP up, type 4 + RTP down", () => {
    const rtp = hex("9070000100000002000000030102");
    const up = wrapMediaPacket({ token: 0x01020304, payload: rtp });
    assert.equal(up.toString("hex"), "03" + "04030201" + rtp.toString("hex"));
    const u = unwrapPacket(up);
    assert.equal(u.isMedia, true);
    assert.equal(u.token, 0x01020304);
    assert.deepEqual(u.payload, rtp);
    const d = unwrapPacket(Buffer.concat([Buffer.from([4]), rtp]));
    assert.equal(d.msgType, MSG_TYPES.AUDIO_RTP_DOWN);
    assert.equal(d.token, undefined);
    assert.deepEqual(d.payload, rtp);
});

function initReply({ cmd = 11, res = 0, callId = CALL_ID, token = 0, addr = "203.0.113.5|40000" } = {}) {
    const head = buildControlHeader({ msgType: MSG_TYPES.SERVER_REPLY, uid: LOCAL_UID, cmd, subCmd: 2 });
    if (res !== 0) return Buffer.concat([head, Buffer.from([res, 0, 0, 0])]);
    const body = Buffer.alloc(14);
    body.writeUInt32LE(0, 0);
    body.writeUInt32LE(callId >>> 0, 4);
    body.writeUInt32LE(token >>> 0, 8);
    body.writeUInt16LE(addr.length, 12);
    return Buffer.concat([head, body, Buffer.from(addr, "latin1")]);
}

test("InitZRTP server reply: accepted (token, public address) and refused", () => {
    const ok = unwrapPacket(initReply({ token: 0xcafebabe }));
    assert.equal(ok.res, 0);
    assert.equal(ok.callId, CALL_ID);
    assert.equal(ok.serverToken, 0xcafebabe);
    assert.equal(ok.publicAddr, "203.0.113.5|40000");
    const no = unwrapPacket(initReply({ res: 7 }));
    assert.equal(no.res, 7);
    assert.equal(no.serverToken, undefined);
});

test("endCallIsPeer only for the active server and this call", () => {
    const active = { host: "127.0.0.1", port: 4200 };
    const p = unwrapPacket(
        Buffer.concat([buildControlHeader({ msgType: 2, cmd: 3 }), Buffer.from([0xd2, 0x02, 0x96, 0x49])]),
    );
    assert.equal(endCallIsPeer(p, { address: "127.0.0.1", port: 4200 }, active, CALL_ID), true);
    assert.equal(endCallIsPeer(p, { address: "127.0.0.1", port: 4201 }, active, CALL_ID), false);
    assert.equal(endCallIsPeer(p, { address: "127.0.0.1", port: 4200 }, active, 99), false);
    assert.deepEqual(parseHostPort("1.2.3.4:4200"), { host: "1.2.3.4", port: 4200 });
    assert.equal(parseHostPort("[::1]:4200"), null);
    assert.equal(parseHostPort("nope"), null);
});

// ---------- fake relay on 127.0.0.1 ----------

/**
 * A minimal relay: answers InitZRTP with a token (or refuses / stays silent), acks Ping,
 * records everything, and can push "peer" audio (type 4) to the client.
 */
async function fakeRelay({ token = 0x0badf00d, mode = "ok", delayMs = 0 } = {}) {
    const sock = dgram.createSocket("udp4");
    const got = { init: [], ping: [], endCall: [], forward: [], audio: [], client: null };
    sock.on("message", (msg, rinfo) => {
        assert.equal(rinfo.address, "127.0.0.1");
        got.client = rinfo;
        const p = unwrapPacket(msg);
        if (p.isMedia) {
            got.audio.push(p);
            return;
        }
        if (p.cmd === 11 || p.cmd === 12) {
            got.init.push(p);
            if (mode === "silent") return;
            const reply =
                mode === "refuse"
                    ? initReply({ cmd: p.cmd, res: 3 })
                    : initReply({ cmd: p.cmd, token, addr: `127.0.0.1|${rinfo.port}` });
            setTimeout(() => sock.send(reply, rinfo.port, rinfo.address), delayMs);
        } else if (p.cmd === 2) {
            got.ping.push(p);
            sock.send(buildControlHeader({ msgType: 2, cmd: 2, token: p.token }), rinfo.port, rinfo.address);
        } else if (p.cmd === 3) {
            got.endCall.push(p);
        } else if (p.cmd === 32) {
            got.forward.push(p);
        }
    });
    await new Promise((r) => sock.bind(0, "127.0.0.1", r));
    const port = sock.address().port;
    return {
        got,
        server: { rtpaddr: `127.0.0.1:${port}`, rtcpaddr: `127.0.0.1:${port + 1}` },
        port,
        sendToClient: (buf) => sock.send(buf, got.client.port, got.client.address),
        close: () => new Promise((r) => sock.close(r)),
    };
}

const loopbackSocket = () => {
    const s = dgram.createSocket("udp4");
    s.bind(0, "127.0.0.1");
    return s;
};

const until = async (cond, ms = 2000) => {
    const t0 = Date.now();
    while (!cond()) {
        if (Date.now() - t0 > ms) throw new Error("timed out waiting");
        await new Promise((r) => setTimeout(r, 5));
    }
};

function negotiation(servers, over = {}) {
    return {
        role: "callee",
        callId: CALL_ID,
        sessId: SESS,
        servers,
        peerUid: PEER_UID,
        localUid: LOCAL_UID,
        video: false,
        config: { srtpMode: 1 },
        p2pCandidates: [],
        ...over,
    };
}

test("engine against a fake relay: Init -> token -> audio both ways -> stop", async () => {
    const relay = await fakeRelay();
    const engine = new ZrtcMediaEngine({ createSocket: loopbackSocket, pingMs: 50, statusMs: 50, timeoutMs: 1000 });
    const heard = [];
    engine.onAudio((f) => heard.push(Buffer.from(f)));
    try {
        const prepared = await engine.prepare(negotiation([relay.server]));
        assert.equal(relay.got.init.length, 1);
        assert.equal(relay.got.init[0].cmd, 12, "callee InitZRTP");
        assert.equal(relay.got.init[0].sessId.toString(), SESS);
        assert.equal(relay.got.init[0].peerUid, PEER_UID);
        assert.deepEqual(prepared.server, relay.server);
        assert.equal(prepared.codec, OPUS_CODEC);
        assert.equal(prepared.extendData.sP2P, 0);
        assert.deepEqual(prepared.extendData.p2p, []);
        assert.equal(prepared.extendData.serverAddr[0].rtp, relay.server.rtpaddr);
        assert.equal(prepared.extendData.select2side, 1);

        engine.sendAudio(Buffer.from("before start: dropped"));
        await engine.start();
        await until(() => relay.got.ping.length >= 1);

        // our audio -> relay: type 3, token, SRTP that the peer can decrypt
        const frames = [Buffer.from("frame-one"), Buffer.from("frame-two"), Buffer.from("frame-three")];
        for (const f of frames) engine.sendAudio(f);
        await until(() => relay.got.audio.length >= 3);
        const peerRx = new SrtpReceiver(keys);
        const out = relay.got.audio.map((a) => {
            assert.equal(a.msgType, 3);
            assert.equal(a.token, 0x0badf00d);
            const h = parseRtpHeader(a.payload);
            assert.equal(h.pt, 112);
            assert.equal(h.ssrc, LOCAL_UID);
            const r = peerRx.unprotect(a.payload);
            assert.ok(r.ok);
            return { h, opus: r.packet.payload.toString() };
        });
        assert.deepEqual(
            out.map((o) => o.opus),
            frames.map(String),
        );
        assert.equal((out[1].h.seq - out[0].h.seq) & 0xffff, 1);
        assert.equal((out[1].h.ts - out[0].h.ts) >>> 0, 320);

        // peer audio -> us: type 4, SRTP with the peer's SSRC; a replay and a forged packet are dropped
        const peerTx = new SrtpSender(keys);
        const peerSeq = new AudioRtpSequencer(PEER_UID);
        const p1 = peerTx.protect(peerSeq.next(), Buffer.from("peer-1"));
        const p2 = peerTx.protect(peerSeq.next(), Buffer.from("peer-2"));
        const forged = Buffer.from(peerTx.protect(peerSeq.next(), Buffer.from("peer-3")));
        forged[forged.length - 2] ^= 1;
        for (const p of [p1, p1, p2, forged]) relay.sendToClient(Buffer.concat([Buffer.from([4]), p]));
        await until(() => engine.stats().rxPackets + engine.stats().rxBad + engine.stats().rxReplay >= 4);
        assert.deepEqual(heard.map(String), ["peer-1", "peer-2"]);
        const st = engine.stats();
        assert.equal(st.rxReplay, 1);
        assert.equal(st.rxBad, 1);
        assert.equal(st.txPackets, 3);

        await until(
            () => relay.got.forward.some((f) => f.subCmd === 10) && relay.got.forward.some((f) => f.subCmd === 8),
        );
        const status = relay.got.forward.find((f) => f.subCmd === 10);
        assert.equal(status.token, 0x0badf00d);
        assert.equal(status.data.readUInt32LE(0), 20);

        await engine.stop();
        await until(() => relay.got.endCall.length >= 1);
        assert.equal(relay.got.endCall[0].callId, CALL_ID);
        assert.equal(relay.got.endCall[0].token, 0x0badf00d);
        const pings = relay.got.ping.length;
        engine.sendAudio(Buffer.from("after stop"));
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(relay.got.ping.length, pings, "no ping after stop");
        assert.equal(relay.got.audio.length, 3);
        await engine.stop(); // idempotent
    } finally {
        await engine.stop();
        await relay.close();
    }
});

test("caller: InitZRTP to every server, fastest kept, refusal ignored, EndCall to the others", async () => {
    const fast = await fakeRelay({ token: 111 });
    const slow = await fakeRelay({ token: 222, delayMs: 80 });
    const refuse = await fakeRelay({ mode: "refuse" });
    const engine = new ZrtcMediaEngine({ createSocket: loopbackSocket, timeoutMs: 1000 });
    try {
        const prepared = await engine.prepare(
            negotiation([slow.server, refuse.server, fast.server], { role: "caller" }),
        );
        for (const r of [fast, slow, refuse]) assert.equal(r.got.init[0].cmd, 11);
        assert.deepEqual(prepared.server, fast.server);
        assert.equal(prepared.extendData.select2side, undefined);
        // the peer answered on the slow server: keep that one
        await engine.start(slow.server.rtpaddr);
        await until(() => slow.got.ping.length >= 1 && fast.got.endCall.length >= 1);
        assert.equal(fast.got.endCall[0].token, 111);
        engine.sendAudio(Buffer.from("x"));
        await until(() => slow.got.audio.length === 1);
        assert.equal(slow.got.audio[0].token, 222);
        assert.equal(fast.got.audio.length, 0);
        assert.equal(refuse.got.endCall.length, 0);
    } finally {
        await engine.stop();
        await Promise.all([fast.close(), slow.close(), refuse.close()]);
    }
});

test("prepare rejects when the relay is silent (timeout) and when every server refuses", async () => {
    const silent = await fakeRelay({ mode: "silent" });
    const refuse = await fakeRelay({ mode: "refuse" });
    try {
        const e1 = new ZrtcMediaEngine({ createSocket: loopbackSocket, timeoutMs: 300 });
        const t0 = Date.now();
        await assert.rejects(e1.prepare(negotiation([silent.server])), /no media server answered/);
        assert.ok(Date.now() - t0 >= 280);
        await e1.stop();
        const e2 = new ZrtcMediaEngine({ createSocket: loopbackSocket, timeoutMs: 1000 });
        await assert.rejects(e2.prepare(negotiation([refuse.server])), /refused/);
        await e2.stop();
    } finally {
        await Promise.all([silent.close(), refuse.close()]);
    }
});

test("prepare validates the negotiation before opening a socket", async () => {
    let sockets = 0;
    const createSocket = () => {
        sockets++;
        return loopbackSocket();
    };
    const e = new ZrtcMediaEngine({ createSocket });
    await assert.rejects(e.prepare(negotiation([])), /no media server/);
    await assert.rejects(
        new ZrtcMediaEngine({ createSocket }).prepare(
            negotiation([{ rtpaddr: "127.0.0.1:1", rtcpaddr: "" }], { sessId: "short" }),
        ),
        /shorter than 30/,
    );
    await assert.rejects(
        new ZrtcMediaEngine({ createSocket }).prepare(negotiation([{ rtpaddr: "[::1]:4200", rtcpaddr: "" }])),
        /IPv4/,
    );
    assert.equal(sockets, 0);
    await assert.rejects(new ZrtcMediaEngine().start(), /prepare\(\) first/);
});

test("peer hangup (EndCall from the active server) and media timeout are reported", async () => {
    const relay = await fakeRelay({ token: 5 });
    const engine = new ZrtcMediaEngine({ createSocket: loopbackSocket, mediaTimeoutMs: 150, timeoutMs: 1000 });
    try {
        await engine.prepare(negotiation([relay.server]));
        await engine.start();
        const timeout = new Promise((r) => engine.once("timeout", r));
        await timeout;
        const peerEnd = new Promise((r) => engine.once("peerEnd", r));
        relay.sendToClient(buildEndCallPacket({ uid: LOCAL_UID, token: 5, callId: 999 }).fill(2, 0, 1)); // other call: ignored
        relay.sendToClient(buildEndCallPacket({ uid: LOCAL_UID, token: 5, callId: CALL_ID }).fill(2, 0, 1));
        await peerEnd;
    } finally {
        await engine.stop();
        await relay.close();
    }
});

test("RelayClient uses the injected socket factory only", async () => {
    const sent = [];
    const fake = {
        handlers: {},
        send(msg, port, host, cb) {
            sent.push({ msg: Buffer.from(msg), port, host });
            cb?.(null);
        },
        on(ev, fn) {
            this.handlers[ev] = fn;
        },
        close(cb) {
            cb?.();
        },
    };
    const c = new RelayClient({
        role: "caller",
        callId: 1,
        localUid: 2,
        peerUid: 3,
        sessId: SESS,
        servers: [{ rtpaddr: "127.0.0.1:4200", rtcpaddr: "" }],
        createSocket: () => fake,
        timeoutMs: 500,
    });
    const p = c.connect();
    assert.equal(sent.length, 1);
    fake.handlers.message(initReply({ token: 42 }), { address: "127.0.0.1", port: 4200 });
    const best = await p;
    assert.equal(best.token, 42);
    assert.equal(best.publicAddr, "203.0.113.5|40000");
    await c.close();
    assert.equal(unwrapPacket(sent.at(-1).msg).cmd, 3);
});

test("CallController + ZrtcMediaEngine answer through the fake relay", async () => {
    const relay = await fakeRelay({ token: 77 });
    const log = [];
    const signaling = {
        ringCall: async (...a) => log.push(["ring", ...a]),
        answerCall: async (...a) => log.push(["answer", ...a]),
        declineCall: async (...a) => log.push(["decline", ...a]),
        endCall: async (...a) => log.push(["end", ...a]),
    };
    let engine;
    const ctl = new CallController({
        signaling,
        createMedia: () => (engine = new ZrtcMediaEngine({ createSocket: loopbackSocket, timeoutMs: 1000 })),
    });
    try {
        await ctl.handleEvent({
            act: "request",
            data: {
                callId: String(CALL_ID),
                uidFrom: String(PEER_UID),
                uidTo: String(LOCAL_UID),
                session: SESS,
                rtpAddress: relay.server.rtpaddr,
                rtcpAddress: relay.server.rtcpaddr,
            },
            callId: String(CALL_ID),
            peerId: "7166459301234567890",
            peerName: "Khách",
            avatar: "",
            isIncoming: true,
            isGroup: false,
            isVideo: false,
            params: {},
            extendData: {},
        });
        await ctl.accept();
        assert.equal(ctl.state, "connected");
        const answer = log.find((l) => l[0] === "answer");
        assert.equal(answer[3].rtpAddress, relay.server.rtpaddr);
        assert.equal(answer[3].session, SESS);
        const ext = JSON.parse(answer[3].extendData);
        assert.equal(ext.sP2P, 0);
        assert.equal(ext.srtpMode, 1);
        await until(() => relay.got.ping.length >= 1);
        engine.sendAudio(Buffer.from("hi"));
        await until(() => relay.got.audio.length === 1);
        await ctl.hangup();
        await until(() => relay.got.endCall.length >= 1);
    } finally {
        await engine?.stop();
        await relay.close();
    }
});
