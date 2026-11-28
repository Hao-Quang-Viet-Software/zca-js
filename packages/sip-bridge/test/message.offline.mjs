// SIP message parse/serialize + digest. Pure functions, no sockets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    parseMessage,
    serializeMessage,
    parseNameAddr,
    parseUri,
    parseVia,
    parseCSeq,
    makeRequest,
    makeResponse,
    newBranch,
    newTag,
    newCallId,
    quoteDisplay,
    splitList,
    SipHeaders,
    parseChallenge,
    digestResponse,
    authorizationHeader,
    parseAuthParams,
} from "../dist/index.js";

const INVITE = [
    "INVITE sip:zalo@pbx.example SIP/2.0",
    "v: SIP/2.0/UDP 10.0.0.2:5060;branch=z9hG4bKa1;rport, SIP/2.0/UDP 10.0.0.3:5070;branch=z9hG4bKb2",
    "Via: SIP/2.0/UDP 10.0.0.4;branch=z9hG4bKc3;received=1.2.3.4",
    "Max-Forwards: 70",
    'f: "Nguyễn, Văn \\"A\\"" <sip:zalo-123@pbx.example>;tag=abc',
    "t: <sip:zalo@pbx.example>",
    "i: call-1@10.0.0.2",
    "CSeq: 7 INVITE",
    "m: <sip:zalo-123@10.0.0.2:5060;transport=udp>",
    "X-Long-Header: first part",
    "  second part",
    "\tthird part",
    "X-Unknown-Thing: keep me",
    "c: application/sdp",
    "l: 5",
    "",
    "v=0\r\nEXTRA-DATA-AFTER-BODY",
].join("\r\n");

test("parse: compact headers, multiple Via, folded + unknown headers, Content-Length bounds the body", () => {
    const m = parseMessage(INVITE);
    assert.equal(m.kind, "request");
    assert.equal(m.method, "INVITE");
    assert.equal(m.uri, "sip:zalo@pbx.example");
    assert.equal(m.headers.get("Call-ID"), "call-1@10.0.0.2");
    assert.equal(m.headers.get("call-id"), "call-1@10.0.0.2");
    assert.equal(m.headers.get("I"), "call-1@10.0.0.2", "compact name works for lookups too");
    assert.equal(m.headers.get("content-type"), "application/sdp");
    const vias = m.headers.getAll("via");
    assert.equal(vias.length, 3);
    assert.equal(parseVia(vias[0]).params.branch, "z9hG4bKa1");
    assert.equal(parseVia(vias[1]).port, 5070);
    assert.deepEqual(parseVia(vias[2]), {
        transport: "UDP",
        host: "10.0.0.4",
        port: null,
        params: { branch: "z9hG4bKc3", received: "1.2.3.4" },
    });
    assert.equal(m.headers.get("x-long-header"), "first part second part third part");
    assert.equal(m.headers.get("X-UNKNOWN-THING"), "keep me");
    assert.equal(m.body, "v=0\r\n");
    const from = parseNameAddr(m.headers.get("from"));
    assert.equal(from.display, 'Nguyễn, Văn "A"', "comma inside quotes is not a list separator");
    assert.equal(from.params.tag, "abc");
    assert.deepEqual(parseCSeq(m.headers.get("cseq")), { seq: 7, method: "INVITE" });
});

test("serialize → parse round trip keeps headers in order and recomputes Content-Length", () => {
    const m = parseMessage(INVITE);
    const wire = serializeMessage(m).toString();
    assert.match(wire, /^INVITE sip:zalo@pbx.example SIP\/2.0\r\nVia: /);
    assert.match(wire, /\r\nCall-ID: call-1@10.0.0.2\r\n/, "compact names are written in long form");
    assert.match(wire, /\r\nContent-Length: 5\r\n\r\nv=0\r\n$/);
    const again = parseMessage(wire);
    assert.deepEqual(again.headers.entries(), m.headers.entries());
    assert.equal(again.body, m.body);

    const body = "v=0\r\ns=Đà Nẵng\r\n"; // multi-byte: length in bytes
    const r = makeRequest(
        "OPTIONS",
        "sip:a@b",
        [
            ["Call-ID", "x"],
            ["Content-Length", "999"],
        ],
        body,
    );
    const parsed = parseMessage(serializeMessage(r));
    assert.equal(parsed.headers.get("content-length"), String(Buffer.byteLength(body)));
    assert.equal(parsed.body, body);
});

test("parse responses, LF-only line endings, missing Content-Length", () => {
    const r = parseMessage("SIP/2.0 180 Ringing\nVia: SIP/2.0/UDP h;branch=z9hG4bK1\nCSeq: 1 INVITE\n\n");
    assert.equal(r.kind, "response");
    assert.equal(r.status, 180);
    assert.equal(r.reason, "Ringing");
    assert.equal(r.body, "");
    const r2 = parseMessage("SIP/2.0 200 OK\r\nCSeq: 1 OPTIONS\r\n\r\nrest");
    assert.equal(r2.body, "rest", "no Content-Length on UDP: rest of the datagram");
    assert.throws(() => parseMessage("HELLO\r\n\r\n"), /start line/);
    assert.throws(() => parseMessage("SIP/2.0 200 OK\r\nbroken header\r\n\r\n"), /header/);
    assert.throws(() => parseMessage("SIP/2.0 200 OK\r\nContent-Length: 10\r\n\r\nabc"), /truncated/);
});

test("makeResponse copies Via list / From / To / Call-ID / CSeq and adds To tag", () => {
    const req = parseMessage(INVITE);
    const res = makeResponse(req, 200, "OK", { toTag: "zz" });
    assert.deepEqual(res.headers.getAll("via"), req.headers.getAll("via"));
    assert.equal(parseNameAddr(res.headers.get("to")).params.tag, "zz");
    assert.equal(res.headers.get("cseq"), "7 INVITE");
    const res2 = makeResponse(req, 200, "OK");
    assert.equal(parseNameAddr(res2.headers.get("to")).params.tag, undefined);
});

test("header helpers: list splitting, URIs, quoting, header injection guard, ids", () => {
    assert.deepEqual(splitList('<sip:a@b;x=1,2>, "x,y" <sip:c@d>, sip:e@f'), [
        "<sip:a@b;x=1,2>",
        '"x,y" <sip:c@d>',
        "sip:e@f",
    ]);
    assert.deepEqual(parseUri("sip:zalo-1@10.0.0.1:5080;transport=udp"), {
        scheme: "sip",
        user: "zalo-1",
        host: "10.0.0.1",
        port: 5080,
        params: { transport: "udp" },
    });
    assert.equal(parseUri("sip:pbx.example").user, "");
    assert.equal(quoteDisplay('A "B"\r\nVia: evil'), '"A \\"B\\"  Via: evil"');
    const h = new SipHeaders();
    assert.throws(() => h.append("X-Test", "a\r\nVia: injected"), /CR\/LF/);
    h.append("route", "<sip:a>").append("Route", "<sip:b>, <sip:c>");
    assert.deepEqual(h.getAll("ROUTE"), ["<sip:a>", "<sip:b>", "<sip:c>"]);
    h.set("route", "<sip:z>");
    assert.deepEqual(h.getAll("route"), ["<sip:z>"]);
    assert.match(newBranch(), /^z9hG4bK[0-9a-f]{20}$/);
    assert.notEqual(newTag(), newTag());
    assert.match(newCallId("10.0.0.1"), /^[0-9a-f]{24}@10\.0\.0\.1$/);
});

// RFC 2617 §3.5 example
const RFC2617 = {
    username: "Mufasa",
    password: "Circle Of Life",
    method: "GET",
    uri: "/dir/index.html",
    nc: 1,
    cnonce: "0a4f113b",
};

test("digest: RFC 2617 §3.5 vector (MD5, qop=auth)", () => {
    const challenge = parseChallenge(
        'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    );
    assert.deepEqual(challenge.qop, ["auth", "auth-int"]);
    assert.equal(challenge.algorithm, "MD5");
    const r = digestResponse({ ...RFC2617, challenge });
    assert.equal(r.response, "6629fae49393a05397450978507c4ef1");
    assert.equal(r.nc, "00000001");
    const h = authorizationHeader({ ...RFC2617, challenge });
    const p = parseAuthParams(h.replace(/^Digest /, ""));
    assert.equal(p.response, "6629fae49393a05397450978507c4ef1");
    assert.equal(p.opaque, "5ccc069c403ebaf9f0171e9517f40e41");
    assert.equal(p.qop, "auth");
    assert.equal(p.nc, "00000001");
    assert.equal(p.uri, "/dir/index.html");
});

test("digest: RFC 7616 §3.9.1 vectors (MD5 and SHA-256)", () => {
    const base = {
        username: "Mufasa",
        password: "Circle of Life",
        method: "GET",
        uri: "/dir/index.html",
        nc: 1,
        cnonce: "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ",
    };
    const ch = (alg) =>
        parseChallenge(
            `Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=${alg}, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"`,
        );
    assert.equal(digestResponse({ ...base, challenge: ch("MD5") }).response, "8ca523f5e9506fed4657c9700eebdbec");
    assert.equal(
        digestResponse({ ...base, challenge: ch("SHA-256") }).response,
        "753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1",
    );
});

test("digest: no qop (RFC 2069 style) and errors", () => {
    const challenge = parseChallenge('Digest realm="r", nonce="n"');
    // MD5(MD5(u:r:p):n:MD5(INVITE:sip:x@y))
    const r = digestResponse({ username: "u", password: "p", method: "INVITE", uri: "sip:x@y", challenge });
    assert.equal(r.qop, undefined);
    const md5 = (s) => createHash("md5").update(s).digest("hex");
    assert.equal(r.response, md5(`${md5("u:r:p")}:n:${md5("INVITE:sip:x@y")}`));
    assert.throws(() => parseChallenge('Basic realm="x"'), /not a Digest/);
    assert.throws(
        () =>
            digestResponse({
                username: "u",
                password: "p",
                method: "INVITE",
                uri: "u",
                challenge: { ...challenge, qop: ["auth-int"] },
            }),
        /unsupported qop/,
    );
});
