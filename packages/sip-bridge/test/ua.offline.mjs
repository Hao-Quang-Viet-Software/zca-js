// SIP UAC against a fake UAS on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SipUa, UdpTransport, parseNameAddr, parseVia, parseAuthParams, buildOffer } from "../dist/index.js";
import { FakeUas, HOST, isReq, isRes, answerSdp, sleep } from "./fake-uas.mjs";

const SDP = buildOffer({ address: HOST, port: 40000, sessionId: 1 });

async function setup({ auth, timers } = {}) {
    const uas = new FakeUas();
    const port = await uas.start();
    const ua = new SipUa({
        transport: new UdpTransport(HOST),
        pbx: { host: HOST, port },
        domain: "hcall.test",
        auth,
        timers: { t1: 40, ...timers },
    });
    await ua.start();
    const events = [];
    const track = (call) => {
        for (const ev of ["progress", "answered", "failed", "ended", "reoffer"]) {
            call.on(ev, (...a) => events.push([ev, ...a]));
        }
        return call;
    };
    const dial = () =>
        track(
            ua.invite({
                toUser: "zalo",
                fromUser: "zalo-123",
                fromDisplay: "Khách A",
                sdp: SDP,
                headers: [["X-Zalo-Peer-Id", "123"]],
            }),
        );
    const done = async () => {
        await ua.stop();
        await uas.close();
    };
    return { uas, ua, dial, events, done };
}

const branchOf = (m) => parseVia(m.headers.get("via")).params.branch;

test("100 → 180 → 200 → ACK → local BYE", async () => {
    const { uas, dial, events, done } = await setup();
    const call = dial();
    const inv = await uas.waitFor(isReq("INVITE"), 3000, 0);
    assert.equal(inv.uri, "sip:zalo@hcall.test");
    assert.equal(parseNameAddr(inv.headers.get("from")).display, "Khách A");
    assert.equal(parseNameAddr(inv.headers.get("from")).uri, "sip:zalo-123@hcall.test");
    assert.equal(inv.headers.get("x-zalo-peer-id"), "123");
    assert.equal(inv.headers.get("content-type"), "application/sdp");
    assert.equal(inv.body, SDP);
    assert.match(branchOf(inv), /^z9hG4bK/);

    uas.respond(inv, 100, "Trying");
    uas.respond(inv, 180, "Ringing");
    uas.respond(inv, 200, "OK", { body: answerSdp(30000), headers: ["Record-Route: <sip:127.0.0.1;lr>"] });
    const ack = await uas.waitFor(isReq("ACK"));
    assert.equal(ack.uri, `sip:fs@${HOST}:${uas.port}`, "ACK for 2xx goes to the remote target (Contact)");
    assert.notEqual(branchOf(ack), branchOf(inv), "ACK for 2xx is a new transaction");
    assert.equal(parseNameAddr(ack.headers.get("to")).params.tag, uas.toTag);
    assert.equal(ack.headers.get("cseq"), inv.headers.get("cseq").replace("INVITE", "ACK"));
    assert.equal(ack.headers.get("route"), "<sip:127.0.0.1;lr>", "route set from Record-Route");
    assert.equal(call.state, "confirmed");

    // retransmitted 200 → ACK again
    const n = uas.received.length;
    uas.respond(inv, 200, "OK", { body: answerSdp(30000) });
    await uas.waitFor(isReq("ACK"), 1000, n);

    const ended = call.hangup();
    const bye = await uas.waitFor(isReq("BYE"));
    assert.equal(bye.headers.get("call-id"), inv.headers.get("call-id"));
    assert.equal(parseNameAddr(bye.headers.get("to")).params.tag, uas.toTag);
    uas.respond(bye, 200, "OK");
    await ended;
    assert.deepEqual(
        events.map((e) => e[0] + (typeof e[1] === "number" ? e[1] : e[0] === "ended" ? ":" + e[1] : "")),
        ["progress100", "progress180", "answered", "ended:local"],
    );
    assert.equal(events[2][1], answerSdp(30000));
    await done();
});

test("407 challenge → ACK → re-INVITE with Proxy-Authorization (verified independently)", async () => {
    const { uas, dial, events, done } = await setup({ auth: { username: "zalo-trunk", password: "s3cret" } });
    dial();
    const inv1 = await uas.waitFor(isReq("INVITE"), 3000, 0);
    uas.respond(inv1, 407, "Proxy Authentication Required", {
        headers: ['Proxy-Authenticate: Digest realm="hcall.test", nonce="abc123", qop="auth", algorithm=MD5'],
    });
    const ack = await uas.waitFor(isReq("ACK"));
    assert.equal(branchOf(ack), branchOf(inv1), "ACK for non-2xx uses the INVITE's branch");
    const inv2 = await uas.waitFor((m) => isReq("INVITE")(m) && m !== inv1 && branchOf(m) !== branchOf(inv1));
    assert.equal(inv2.headers.get("call-id"), inv1.headers.get("call-id"));
    assert.equal(
        parseNameAddr(inv2.headers.get("from")).params.tag,
        parseNameAddr(inv1.headers.get("from")).params.tag,
    );
    const seq = (m) => Number(m.headers.get("cseq").split(" ")[0]);
    assert.equal(seq(inv2), seq(inv1) + 1);

    const auth = inv2.headers.get("proxy-authorization");
    assert.ok(auth?.startsWith("Digest "));
    const p = parseAuthParams(auth.slice(7));
    const md5 = (s) => createHash("md5").update(s).digest("hex");
    const ha1 = md5("zalo-trunk:hcall.test:s3cret");
    const ha2 = md5(`INVITE:${p.uri}`);
    assert.equal(p.uri, "sip:zalo@hcall.test");
    assert.equal(p.response, md5(`${ha1}:abc123:${p.nc}:${p.cnonce}:auth:${ha2}`));

    // a second challenge is not retried forever
    uas.respond(inv2, 407, "Proxy Authentication Required", {
        headers: ['Proxy-Authenticate: Digest realm="hcall.test", nonce="xyz", qop="auth"'],
    });
    await uas.waitFor((m) => isReq("ACK")(m) && branchOf(m) === branchOf(inv2));
    await sleep(100);
    assert.deepEqual(events.at(-1), ["failed", 407, "Proxy Authentication Required"]);
    assert.equal(uas.received.filter(isReq("INVITE")).length, 2);
    await done();
});

test("486 Busy → ACK → failed", async () => {
    const { uas, dial, events, done } = await setup();
    const call = dial();
    const inv = await uas.waitFor(isReq("INVITE"), 3000, 0);
    uas.respond(inv, 100, "Trying");
    uas.respond(inv, 486, "Busy Here");
    const ack = await uas.waitFor(isReq("ACK"));
    assert.equal(branchOf(ack), branchOf(inv));
    assert.equal(parseNameAddr(ack.headers.get("to")).params.tag, uas.toTag);
    await call.done;
    assert.deepEqual(events.at(-1), ["failed", 486, "Busy Here"]);
    await done();
});

test("CANCEL before answer → 200 (CANCEL) + 487 (INVITE) → ACK", async () => {
    const { uas, dial, events, done } = await setup();
    const call = dial();
    const inv = await uas.waitFor(isReq("INVITE"), 3000, 0);
    uas.respond(inv, 100, "Trying");
    uas.respond(inv, 180, "Ringing");
    await sleep(50);
    const hung = call.hangup();
    const cancel = await uas.waitFor(isReq("CANCEL"));
    assert.equal(branchOf(cancel), branchOf(inv), "CANCEL matches the INVITE transaction");
    assert.equal(cancel.uri, inv.uri);
    assert.equal(cancel.headers.get("cseq"), inv.headers.get("cseq").replace("INVITE", "CANCEL"));
    assert.equal(parseNameAddr(cancel.headers.get("to")).params.tag, undefined);
    uas.respond(cancel, 200, "OK");
    uas.respond(inv, 487, "Request Terminated");
    await uas.waitFor(isReq("ACK"));
    await hung;
    assert.deepEqual(events.at(-1), ["failed", 487, "Request Terminated"]);
    await done();
});

test("hangup before any provisional: CANCEL waits for the first 1xx", async () => {
    const { uas, dial, done } = await setup();
    const call = dial();
    const inv = await uas.waitFor(isReq("INVITE"), 3000, 0);
    const hung = call.hangup();
    await sleep(60);
    assert.equal(uas.received.filter(isReq("CANCEL")).length, 0);
    uas.respond(inv, 100, "Trying");
    const cancel = await uas.waitFor(isReq("CANCEL"));
    uas.respond(cancel, 200, "OK");
    uas.respond(inv, 487, "Request Terminated");
    await hung;
    await done();
});

test("remote BYE, in-dialog OPTIONS and re-INVITE (answered with the same SDP)", async () => {
    const { uas, dial, events, done } = await setup();
    const call = dial();
    const inv = await uas.waitFor(isReq("INVITE"), 3000, 0);
    uas.respond(inv, 200, "OK", { body: answerSdp(30000) });
    await uas.waitFor(isReq("ACK"));

    uas.request("OPTIONS", inv);
    const opt = await uas.waitFor(isRes(200, "OPTIONS"));
    assert.match(opt.headers.get("allow"), /INVITE/);

    uas.request("INVITE", inv, { body: answerSdp(30002) });
    const re = await uas.waitFor(isRes(200, "INVITE"));
    assert.equal(re.body, SDP, "same SDP as the offer");
    assert.ok(re.headers.get("contact"));
    assert.deepEqual(events.at(-1), ["reoffer", answerSdp(30002)]);

    uas.request("BYE", inv);
    const ok = await uas.waitFor(isRes(200, "BYE"));
    assert.equal(ok.headers.get("call-id"), inv.headers.get("call-id"));
    await call.done;
    assert.deepEqual(events.at(-1), ["ended", "remote", "bye"]);

    // unknown dialog → 481; out-of-dialog OPTIONS → 200
    uas.request("BYE", inv);
    await uas.waitFor(isRes(481, "BYE"));
    uas.sendRaw(
        [
            `OPTIONS sip:x@${HOST} SIP/2.0`,
            `Via: SIP/2.0/UDP ${HOST}:${uas.port};branch=z9hG4bKping`,
            "From: <sip:fs@hcall.test>;tag=1",
            "To: <sip:x@hcall.test>",
            "Call-ID: ping-1",
            "CSeq: 1 OPTIONS",
            "Content-Length: 0",
            "",
            "",
        ].join("\r\n"),
    );
    const pong = await uas.waitFor(isRes(200, "OPTIONS"), 1000, uas.received.length);
    assert.ok(parseNameAddr(pong.headers.get("to")).params.tag);
    await done();
});

test("INVITE retransmission (Timer A) when the first one is lost", async () => {
    const { uas, dial, events, done } = await setup();
    const call = dial();
    const first = await uas.waitFor(isReq("INVITE"), 3000, 0);
    // drop it; wait for the retransmission
    const again = await uas.waitFor((m) => isReq("INVITE")(m) && m !== first, 1000);
    assert.equal(branchOf(again), branchOf(first), "retransmission = same transaction");
    assert.equal(again.headers.get("cseq"), first.headers.get("cseq"));
    uas.respond(again, 200, "OK", { body: answerSdp(30000) });
    await uas.waitFor(isReq("ACK"));
    assert.equal(call.state, "confirmed");
    const n = uas.received.filter(isReq("INVITE")).length;
    await sleep(200);
    assert.equal(uas.received.filter(isReq("INVITE")).length, n, "no more retransmissions after a response");
    assert.equal(events[0][0], "answered");
    void call.hangup();
    await done();
});

test("Timer B: no response at all → failed 408", async () => {
    const { uas, dial, events, done } = await setup({ timers: { t1: 20, timeout: 300 } });
    const call = dial();
    await call.done;
    assert.deepEqual(events.at(-1), ["failed", 408, "Request Timeout"]);
    const invites = uas.received.filter(isReq("INVITE")).length;
    assert.ok(invites >= 4, `retransmitted (${invites} INVITEs: 0, 20, 60, 140, 300 ms)`);
    await done();
});
