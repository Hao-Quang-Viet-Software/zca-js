// Offline tests: fake signaling + fake engines, no network, no Zalo account.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    CallController,
    NullMediaEngine,
    ZrtcMediaEngine,
    OPUS_CODEC,
    negotiationFromIncoming,
    isStaleCallEvent,
    jsonCpp,
} from "../dist/index.js";

const NOW = 1_800_000_000_000;

function incoming(over = {}) {
    return {
        act: "request",
        data: {
            callId: "1234567890",
            uidN: "7166459301234567890",
            uidFrom: "123456789",
            uidTo: "987654321",
            session: "S".repeat(40),
            rtpAddress: "10.0.0.1:4200",
            rtcpAddress: "10.0.0.1:4201",
            ts: NOW - 1000,
        },
        callId: "1234567890",
        peerId: "7166459301234567890",
        peerName: "Khách A",
        avatar: "",
        isIncoming: true,
        isGroup: false,
        isVideo: false,
        params: { zrtc_config: { srtpMode: 1 } },
        extendData: { serverAddr: [{ rtp: "10.0.0.1:4200", rtcpIPv6: "" }], p2p: [{ ip: "1.2.3.4" }] },
        ...over,
    };
}

function fakeSignaling(fail = {}) {
    const log = [];
    const mk =
        (name) =>
        async (...args) => {
            log.push([name, ...args]);
            if (fail[name]) throw new Error(name + " failed");
            return {};
        };
    return { log, ringCall: mk("ring"), answerCall: mk("answer"), declineCall: mk("decline"), endCall: mk("end") };
}

class FakeEngine {
    silent = false;
    calls = [];
    constructor(fail = {}) {
        this.fail = fail;
    }
    async prepare(n) {
        this.calls.push("prepare");
        if (this.fail.prepare) throw new Error("no relay");
        return { server: n.servers[0], codec: OPUS_CODEC, extendData: { srtpMode: 1, callType: 0 } };
    }
    async start() {
        this.calls.push("start");
    }
    sendAudio() {}
    onAudio() {}
    async stop() {
        this.calls.push("stop");
    }
    stats() {
        return { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0 };
    }
}

function make(opts = {}) {
    const signaling = opts.signaling ?? fakeSignaling();
    const engines = [];
    const ctl = new CallController({
        signaling,
        createMedia: () => {
            const e = opts.engine ? opts.engine() : new FakeEngine();
            engines.push(e);
            return e;
        },
        ringTimeoutMs: opts.ringTimeoutMs ?? 0,
        allowSilentAnswer: opts.allowSilentAnswer,
        now: () => NOW,
    });
    const events = [];
    ctl.on("incoming", (i) => events.push(["incoming", i.callId]));
    ctl.on("connected", (id) => events.push(["connected", id]));
    ctl.on("ended", (r, id) => events.push(["ended", r, id]));
    ctl.on("error", () => {});
    return { ctl, signaling, engines, events };
}

test("negotiationFromIncoming takes the caller's server, uids, session", () => {
    const n = negotiationFromIncoming(incoming());
    assert.equal(n.role, "callee");
    assert.equal(n.callId, 1234567890);
    assert.equal(n.sessId.length, 40);
    assert.deepEqual(n.servers[0], { rtpaddr: "10.0.0.1:4200", rtcpaddr: "10.0.0.1:4201", rtpIPv6: "", rtcpIPv6: "" });
    assert.equal(n.peerUid, 123456789);
    assert.equal(n.localUid, 987654321);
    assert.deepEqual(n.config, { srtpMode: 1 });
    assert.equal(n.p2pCandidates.length, 1);
    assert.throws(() => negotiationFromIncoming(incoming({ act: "end_call" })), /not an incoming/);
    assert.throws(() => negotiationFromIncoming(incoming({ data: { callId: "1" } })), /without callId or session/);
});

test("stale events are detected", () => {
    assert.equal(isStaleCallEvent(incoming(), NOW), false);
    assert.equal(isStaleCallEvent(incoming({ data: { ts: NOW - 61_000 } }), NOW), true);
    assert.equal(isStaleCallEvent(incoming({ data: {} }), NOW), false);
    assert.equal(jsonCpp({ b: 1, a: 2 }), '{"a":2,"b":1}\n');
});

test("incoming → ring → accept → connected → remote hang up", async () => {
    const { ctl, signaling, engines, events } = make();
    assert.equal(await ctl.handleEvent(incoming()), true);
    assert.equal(ctl.state, "ringing");
    assert.deepEqual(signaling.log[0], ["ring", "7166459301234567890", "1234567890"]);

    await ctl.accept();
    assert.equal(ctl.state, "connected");
    const answer = signaling.log[1];
    assert.equal(answer[0], "answer");
    assert.deepEqual(answer[3], {
        session: "S".repeat(40),
        rtpAddress: "10.0.0.1:4200",
        rtcpAddress: "10.0.0.1:4201",
        codec: OPUS_CODEC,
        extendData: '{"callType":0,"srtpMode":1}\n',
    });
    assert.deepEqual(engines[0].calls, ["prepare", "start"]);

    assert.equal(await ctl.handleEvent({ ...incoming(), act: "end_call" }), true);
    assert.equal(ctl.state, "idle");
    assert.deepEqual(engines[0].calls, ["prepare", "start", "stop"]);
    assert.deepEqual(events, [
        ["incoming", "1234567890"],
        ["connected", "1234567890"],
        ["ended", "remote_end", "1234567890"],
    ]);
    assert.equal(signaling.log.length, 2, "no extra signal when the other side hung up");
});

test("decline sends answer status 3 (declineCall) with the session", async () => {
    const { ctl, signaling, events } = make();
    await ctl.handleEvent(incoming());
    await ctl.decline();
    assert.deepEqual(signaling.log[1], ["decline", "7166459301234567890", "1234567890", "S".repeat(40)]);
    assert.deepEqual(events.at(-1), ["ended", "declined", "1234567890"]);
});

test("hangup after connect sends endcall", async () => {
    const { ctl, signaling } = make();
    await ctl.handleEvent(incoming());
    await ctl.accept();
    await ctl.hangup();
    assert.deepEqual(signaling.log.at(-1), ["end", "7166459301234567890", "1234567890"]);
});

test("silent engine: refuse to answer unless allowed", async () => {
    const { ctl } = make({ engine: () => new NullMediaEngine() });
    await ctl.handleEvent(incoming());
    await assert.rejects(ctl.accept(), /silent media engine/);
    assert.equal(ctl.state, "ringing", "still ringing, can still decline");

    const ok = make({ engine: () => new NullMediaEngine(), allowSilentAnswer: true });
    await ok.ctl.handleEvent(incoming());
    await ok.ctl.accept();
    assert.equal(ok.ctl.state, "connected");
});

test("media failure before the answer signal declines (not endcall)", async () => {
    const { ctl, signaling, events } = make({ engine: () => new FakeEngine({ prepare: true }) });
    await ctl.handleEvent(incoming());
    await ctl.accept();
    assert.equal(signaling.log.at(-1)[0], "decline");
    assert.deepEqual(events.at(-1), ["ended", "media_error", "1234567890"]);
});

test("ignores: stale, replayed, second call while busy, group, other callIds", async () => {
    const { ctl, signaling } = make();
    assert.equal(await ctl.handleEvent(incoming({ data: { ...incoming().data, ts: NOW - 120_000 } })), false);
    assert.equal(await ctl.handleEvent({ ...incoming(), isGroup: true }), false);

    await ctl.handleEvent(incoming());
    assert.equal(
        await ctl.handleEvent(incoming({ callId: "2", data: { ...incoming().data, callId: "2" } })),
        false,
        "busy",
    );
    assert.equal(await ctl.handleEvent({ ...incoming(), act: "end_call", callId: "999" }), false);
    await ctl.decline();
    assert.equal(await ctl.handleEvent(incoming()), false, "replay of a finished call");
    assert.equal(signaling.log.filter((l) => l[0] === "ring").length, 1);
});

test("caller cancels while ringing", async () => {
    const { ctl, signaling, events } = make();
    await ctl.handleEvent(incoming());
    await ctl.handleEvent({ ...incoming(), act: "cancel" });
    assert.deepEqual(events.at(-1), ["ended", "remote_cancel", "1234567890"]);
    assert.equal(signaling.log.length, 1);
});

test("ring timeout declines automatically", async () => {
    const { ctl, signaling, events } = make({ ringTimeoutMs: 20 });
    await ctl.handleEvent(incoming());
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(signaling.log.at(-1)[0], "decline");
    assert.deepEqual(events.at(-1), ["ended", "ring_timeout", "1234567890"]);
});

test("ring signal failure ends the call", async () => {
    const { ctl, events } = make({ signaling: fakeSignaling({ ring: true }) });
    assert.equal(await ctl.handleEvent(incoming()), true);
    assert.equal(ctl.state, "idle");
    assert.deepEqual(events.at(-1), ["ended", "signal_error", "1234567890"]);
});

test("ZrtcMediaEngine is a real (non-silent) engine; prepare needs a media server", async () => {
    const e = new ZrtcMediaEngine();
    assert.equal(e.silent, false);
    await assert.rejects(e.prepare({ ...negotiationFromIncoming(incoming()), servers: [] }), /no media server/);
});

test("video calls are declined at once (only 1-1 voice supported)", async () => {
    const { ctl, signaling, events } = make();
    assert.equal(await ctl.handleEvent(incoming({ isVideo: true })), true);
    assert.equal(signaling.log.length, 1);
    assert.equal(signaling.log[0][0], "decline", "no ring, straight decline");
    assert.deepEqual(events, [["ended", "video_unsupported", "1234567890"]]);
    assert.equal(ctl.state, "idle");
});
