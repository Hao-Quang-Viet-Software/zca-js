// Fake UAS (FreeSWITCH stand-in) on 127.0.0.1 for the offline tests. Builds its messages as raw text.
import { createSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import { parseMessage, parseNameAddr } from "../dist/index.js";

export const HOST = "127.0.0.1";

export class FakeUas extends EventEmitter {
    received = [];
    peer = null;
    toTag = "uas" + Math.random().toString(16).slice(2, 8);
    cseq = 1000;

    async start() {
        this.sock = createSocket("udp4");
        this.sock.on("message", (buf, rinfo) => {
            const msg = parseMessage(buf);
            msg.raw = buf.toString();
            msg.from = rinfo;
            this.peer = rinfo;
            this.received.push(msg);
            this.emit("message", msg);
            if (msg.kind === "request") this.emit(msg.method, msg);
        });
        await new Promise((r) => this.sock.bind(0, HOST, r));
        this.port = this.sock.address().port;
        return this.port;
    }

    close() {
        return new Promise((r) => this.sock.close(r));
    }

    sendRaw(text, to = this.peer) {
        this.sock.send(Buffer.from(text), to.port, to.address);
    }

    /** response to `req` as raw text */
    respond(req, status, reason, { body = "", headers = [], tag = status > 100 ? this.toTag : null } = {}) {
        const h = req.headers;
        let to = h.get("to");
        if (tag && !parseNameAddr(to).params.tag) to += `;tag=${tag}`;
        const lines = [`SIP/2.0 ${status} ${reason}`];
        for (const v of h.getAll("via")) lines.push(`Via: ${v}`);
        lines.push(`From: ${h.get("from")}`, `To: ${to}`, `Call-ID: ${h.get("call-id")}`, `CSeq: ${h.get("cseq")}`);
        if (status >= 200 && status < 300 && req.method === "INVITE") {
            lines.push(`Contact: <sip:fs@${HOST}:${this.port}>`);
        }
        lines.push(...headers);
        if (body) lines.push("Content-Type: application/sdp");
        lines.push(`Content-Length: ${Buffer.byteLength(body)}`, "", body);
        this.sendRaw(lines.join("\r\n"), req.from);
    }

    /** in-dialog request towards the UAC (BYE, OPTIONS, re-INVITE) based on its INVITE */
    request(method, invite, { body = "", headers = [] } = {}) {
        const h = invite.headers;
        const contact = parseNameAddr(h.get("contact")).uri;
        const branch = "z9hG4bKuas" + Math.random().toString(16).slice(2);
        const fromTag = parseNameAddr(h.get("from")).params.tag;
        const lines = [
            `${method} ${contact} SIP/2.0`,
            `Via: SIP/2.0/UDP ${HOST}:${this.port};branch=${branch}`,
            "Max-Forwards: 70",
            `From: <${parseNameAddr(h.get("to")).uri}>;tag=${this.toTag}`,
            `To: <${parseNameAddr(h.get("from")).uri}>;tag=${fromTag}`,
            `Call-ID: ${h.get("call-id")}`,
            `CSeq: ${this.cseq++} ${method}`,
            ...headers,
        ];
        if (body) lines.push("Content-Type: application/sdp");
        lines.push(`Content-Length: ${Buffer.byteLength(body)}`, "", body);
        this.sendRaw(lines.join("\r\n"), invite.from);
        return branch;
    }

    /** next message matching `pred` (already received ones included when `since` is given) */
    waitFor(pred, timeoutMs = 3000, since = this.received.length) {
        for (const m of this.received.slice(since)) if (pred(m)) return Promise.resolve(m);
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => {
                this.off("message", on);
                reject(new Error("FakeUas.waitFor timeout"));
            }, timeoutMs);
            const on = (m) => {
                if (!pred(m)) return;
                clearTimeout(t);
                this.off("message", on);
                resolve(m);
            };
            this.on("message", on);
        });
    }
}

export const isReq = (method) => (m) => m.kind === "request" && m.method === method;
export const isRes = (status, method) => (m) =>
    m.kind === "response" && m.status === status && (!method || m.headers.get("cseq").endsWith(method));

/** SDP answer from the fake, RTP at `port` */
export function answerSdp(port, { pt = 111, host = HOST } = {}) {
    return [
        "v=0",
        `o=FreeSWITCH 1 2 IN IP4 ${host}`,
        "s=FreeSWITCH",
        `c=IN IP4 ${host}`,
        "t=0 0",
        `m=audio ${port} RTP/AVP ${pt} 101`,
        `a=rtpmap:${pt} opus/48000/2`,
        `a=fmtp:${pt} useinbandfec=1; maxplaybackrate=16000`,
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-16",
        "a=ptime:20",
        "",
    ].join("\r\n");
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
