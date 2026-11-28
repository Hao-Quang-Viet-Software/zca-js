// End-to-end: fake CallController + fake MediaEngine ↔ ZaloSipBridge ↔ fake FreeSWITCH (SIP + RTP), all on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import {
    ZaloSipBridge,
    captureMedia,
    parseNameAddr,
    parseAnswer,
    buildRtpPacket,
    parseRtpPacket,
} from "../dist/index.js";
import { FakeUas, HOST, isReq, answerSdp, sleep } from "./fake-uas.mjs";

class FakeEngine {
    sent = [];
    listeners = [];
    sendAudio(frame) {
        this.sent.push([...frame]);
    }
    onAudio(l) {
        this.listeners.push(l);
    }
    /** audio from the Zalo user */
    speak(frame) {
        for (const l of this.listeners) l(new Uint8Array(frame));
    }
}

/** CallController stand-in: same event names and methods */
class FakeController extends EventEmitter {
    log = [];
    state = "idle";
    constructor(createMedia) {
        super();
        this.createMedia = createMedia;
    }
    ring(info) {
        this.info = info;
        this.state = "ringing";
        this.emit("incoming", info);
    }
    async accept() {
        this.log.push("accept");
        if (this.state !== "ringing") throw new Error("no ringing call");
        this.createMedia();
        this.state = "connected";
        this.emit("connected", this.info.callId);
    }
    async decline() {
        this.log.push("decline");
        this.end("declined");
    }
    async hangup() {
        this.log.push("hangup");
        this.end("hangup");
    }
    /** the Zalo caller hung up / cancelled */
    remoteEnd(reason = "remote_end") {
        this.end(reason);
    }
    end(reason) {
        if (this.state === "idle") return;
        this.state = "idle";
        this.emit("ended", reason, this.info.callId);
    }
}

const INFO = { callId: "1234567890", peerId: "7166459301234567890", peerName: 'Khách "VIP"', avatar: "", video: false };

async function setup(opts = {}) {
    const uas = new FakeUas();
    const sipPort = await uas.start();
    const pbxRtp = createSocket("udp4");
    await new Promise((r) => pbxRtp.bind(0, HOST, r));
    const pbxRtpPort = pbxRtp.address().port;
    const pbxGot = [];
    pbxRtp.on("message", (m) => pbxGot.push(parseRtpPacket(m)));

    const engines = [];
    const media = captureMedia(() => {
        const e = new FakeEngine();
        engines.push(e);
        return e;
    });
    const ctl = new FakeController(media.create);
    const bridge = new ZaloSipBridge({
        pbx: { host: HOST, port: sipPort, transport: "udp" },
        localHost: HOST,
        toUser: "zalo",
        domain: "hcall.test",
        timers: { t1: 40 },
        ringTimeoutMs: 0,
        ...opts,
    });
    const events = [];
    for (const ev of ["dialing", "progress", "answered", "bridged", "failed", "ended"]) {
        bridge.on(ev, (...a) => events.push([ev, ...a]));
    }
    bridge.on("error", (e) => events.push(["error", String(e)]));
    const detach = bridge.attach(ctl, media.current);
    await bridge.start();
    const ended = () =>
        new Promise((r) => {
            const t = events.find((e) => e[0] === "ended");
            if (t) return r(t);
            bridge.once("ended", (...a) => r(["ended", ...a]));
        });
    const done = async () => {
        detach();
        await bridge.stop();
        await uas.close();
        await new Promise((r) => pbxRtp.close(r));
    };
    return { uas, pbxRtp, pbxRtpPort, pbxGot, engines, ctl, bridge, events, ended, done };
}

function rtpTo(sock, port, seq, payload, pt = 111) {
    sock.send(
        buildRtpPacket({
            payloadType: pt,
            marker: seq === 0,
            sequence: seq,
            timestamp: seq * 960,
            ssrc: 99,
            payload: new Uint8Array(payload),
        }),
        port,
        HOST,
    );
}

test("incoming → INVITE → 180 → 200 → accept → Opus both ways → Zalo hangs up → BYE", async () => {
    const s = await setup();
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    const from = parseNameAddr(inv.headers.get("from"));
    assert.equal(from.display, 'Khách "VIP"');
    assert.equal(from.uri, "sip:zalo-7166459301234567890@hcall.test");
    assert.equal(inv.uri, "sip:zalo@hcall.test");
    assert.equal(inv.headers.get("x-zalo-peer-id"), INFO.peerId);
    assert.equal(inv.headers.get("x-zalo-call-id"), INFO.callId);
    const offer = parseAnswer(inv.body);
    assert.equal(offer.opusPt, 111);
    assert.equal(offer.address, HOST);

    s.uas.respond(inv, 100, "Trying");
    s.uas.respond(inv, 180, "Ringing");
    await sleep(50);
    assert.deepEqual(s.ctl.log, [], "no answer on 180 (answerOn=connected)");

    s.uas.respond(inv, 200, "OK", { body: answerSdp(s.pbxRtpPort) });
    await s.uas.waitFor(isReq("ACK"));
    await sleep(50);
    assert.deepEqual(s.ctl.log, ["accept"]);
    assert.equal(s.engines.length, 1);
    const engine = s.engines[0];

    // Zalo → PBX
    for (let i = 0; i < 5; i++) engine.speak([0xf8, i]);
    // PBX → Zalo
    for (let i = 0; i < 4; i++) rtpTo(s.pbxRtp, offer.port, i, [0xfc, i]);
    rtpTo(s.pbxRtp, offer.port, 4, [0, 0], 0); // PCMU: dropped
    await sleep(100);

    assert.equal(s.pbxGot.length, 5);
    assert.deepEqual(
        s.pbxGot.map((p) => [...p.payload]),
        [0, 1, 2, 3, 4].map((i) => [0xf8, i]),
    );
    assert.deepEqual(
        s.pbxGot.map((p) => p.payloadType),
        [111, 111, 111, 111, 111],
    );
    assert.equal(s.pbxGot[0].marker, true);
    for (let i = 1; i < 5; i++) assert.equal((s.pbxGot[i].timestamp - s.pbxGot[i - 1].timestamp) >>> 0, 960);
    assert.deepEqual(
        engine.sent,
        [0, 1, 2, 3].map((i) => [0xfc, i]),
    );

    s.ctl.remoteEnd("remote_end");
    const bye = await s.uas.waitFor(isReq("BYE"));
    s.uas.respond(bye, 200, "OK");
    const [, callId, reason, detail, stats] = await s.ended();
    assert.equal(callId, INFO.callId);
    assert.equal(reason, "zalo_ended");
    assert.equal(detail, "remote_end");
    assert.equal(stats.txPackets, 5);
    assert.equal(stats.rxPackets, 4);
    assert.deepEqual(s.ctl.log, ["accept"], "no hangup/decline back to Zalo: it ended there");
    assert.deepEqual(
        s.events.map((e) => e[0]),
        ["dialing", "progress", "progress", "answered", "bridged", "ended"],
    );
    assert.equal(s.bridge.activeCalls, 0);
    await s.done();
});

test("PBX 486 Busy → ACK → controller.decline()", async () => {
    const s = await setup();
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    s.uas.respond(inv, 100, "Trying");
    s.uas.respond(inv, 486, "Busy Here");
    await s.uas.waitFor(isReq("ACK"));
    const [, , reason, detail] = await s.ended();
    assert.equal(reason, "pbx_rejected");
    assert.equal(detail, "486 Busy Here");
    assert.deepEqual(s.ctl.log, ["decline"]);
    assert.equal(s.engines.length, 0, "never answered Zalo");
    await s.done();
});

test("Zalo caller gives up while the PBX rings → CANCEL → 487 → ACK; no decline", async () => {
    const s = await setup();
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    s.uas.respond(inv, 180, "Ringing");
    await sleep(30);
    s.ctl.remoteEnd("remote_cancel");
    const cancel = await s.uas.waitFor(isReq("CANCEL"));
    s.uas.respond(cancel, 200, "OK");
    s.uas.respond(inv, 487, "Request Terminated");
    await s.uas.waitFor(isReq("ACK"));
    const [, , reason] = await s.ended();
    assert.equal(reason, "zalo_ended");
    assert.deepEqual(s.ctl.log, []);
    await s.done();
});

test("PBX hangs up (BYE) → 200 → controller.hangup()", async () => {
    const s = await setup();
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    s.uas.respond(inv, 200, "OK", { body: answerSdp(s.pbxRtpPort) });
    await s.uas.waitFor(isReq("ACK"));
    await sleep(30);
    s.uas.request("BYE", inv);
    const [, , reason] = await s.ended();
    assert.equal(reason, "pbx_hangup");
    assert.deepEqual(s.ctl.log, ["accept", "hangup"]);
    assert.equal(s.uas.received.filter(isReq("BYE")).length, 0, "we did not send our own BYE");
    await s.done();
});

test("ring timeout → CANCEL + decline", async () => {
    const s = await setup({ ringTimeoutMs: 150 });
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    s.uas.respond(inv, 180, "Ringing");
    const cancel = await s.uas.waitFor(isReq("CANCEL"));
    s.uas.respond(cancel, 200, "OK");
    s.uas.respond(inv, 487, "Request Terminated");
    const [, , reason] = await s.ended();
    assert.equal(reason, "pbx_timeout");
    assert.deepEqual(s.ctl.log, ["decline"]);
    await s.done();
});

test("200 without opus → BYE + decline (codec_mismatch)", async () => {
    const s = await setup();
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    const pcmu = answerSdp(s.pbxRtpPort).replace(/111/g, "0").replace("opus/48000/2", "PCMU/8000");
    s.uas.respond(inv, 200, "OK", { body: pcmu });
    const bye = await s.uas.waitFor(isReq("BYE"));
    s.uas.respond(bye, 200, "OK");
    const [, , reason] = await s.ended();
    assert.equal(reason, "codec_mismatch");
    assert.deepEqual(s.ctl.log, ["decline"]);
    await s.done();
});

test("answerOn=early: 183 with SDP answers Zalo before the 200; audio flows on early media", async () => {
    const s = await setup({
        answerOn: "early",
        fromDisplay: (i) => `Zalo ${i.peerId.slice(-4)}`,
        extraHeaders: { "X-Tenant": "hqv" },
    });
    s.ctl.ring(INFO);
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    assert.equal(parseNameAddr(inv.headers.get("from")).display, "Zalo 7890");
    assert.equal(inv.headers.get("x-tenant"), "hqv");
    s.uas.respond(inv, 183, "Session Progress", { body: answerSdp(s.pbxRtpPort) });
    await sleep(60);
    assert.deepEqual(s.ctl.log, ["accept"]);
    s.engines[0].speak([1, 2, 3]);
    await sleep(50);
    assert.equal(s.pbxGot.length, 1);
    s.uas.respond(inv, 200, "OK", { body: answerSdp(s.pbxRtpPort) });
    await s.uas.waitFor(isReq("ACK"));
    s.ctl.remoteEnd();
    const bye = await s.uas.waitFor(isReq("BYE"));
    s.uas.respond(bye, 200, "OK");
    await s.ended();
    await s.done();
});

test("lower-level bridgeCall: accept failure → BYE to the PBX", async () => {
    const s = await setup();
    const log = [];
    const call = s.bridge.bridgeCall({
        info: { ...INFO, callId: "42" },
        accept: async () => {
            log.push("accept");
            throw new Error("relay unreachable");
        },
        decline: async () => log.push("decline"),
        hangup: async () => log.push("hangup"),
        media: () => null,
    });
    const inv = await s.uas.waitFor(isReq("INVITE"), 3000, 0);
    s.uas.respond(inv, 200, "OK", { body: answerSdp(s.pbxRtpPort) });
    const bye = await s.uas.waitFor(isReq("BYE"));
    s.uas.respond(bye, 200, "OK");
    await call.finished;
    assert.deepEqual(log, ["accept", "hangup"]);
    const ended = s.events.find((e) => e[0] === "ended");
    assert.equal(ended[2], "media_error");
    await s.done();
});
