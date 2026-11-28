/**
 * Minimal SIP user agent, client side of outgoing INVITEs over UDP (RFC 3261 subset).
 *
 * - every request goes to one next hop (the PBX), like an outbound proxy / trunk peer
 * - INVITE client transaction: Timer A retransmission (T1 doubling), Timer B (64*T1) timeout,
 *   ACK for non-2xx (same branch) and for 2xx (new branch, re-sent on 2xx retransmission)
 * - 401/407 → one re-INVITE with Digest credentials (another one when the server says stale=true)
 * - CANCEL before the final response (deferred until a provisional response arrives, RFC 3261 §9.1)
 * - BYE after 2xx; incoming BYE / re-INVITE / UPDATE / OPTIONS / INFO answered
 * - non-INVITE client transactions: Timer E / F
 * No TCP/TLS, no forking, no session timers, no PRACK.
 */
import { EventEmitter } from "node:events";
import { authorizationHeader, parseChallenge, type DigestChallenge } from "./digest.js";
import {
    formatNameAddr,
    makeRequest,
    makeResponse,
    newBranch,
    newCallId,
    newTag,
    parseCSeq,
    parseMessage,
    parseNameAddr,
    parseVia,
    serializeMessage,
    type SipMessage,
    type SipRequest,
    type SipResponse,
} from "./message.js";
import type { RemoteInfo, SipTransport } from "./transport.js";

export type SipTimers = {
    /** RTT estimate, default 500 ms */
    t1: number;
    /** max non-INVITE retransmit interval, default 4 s */
    t2: number;
    /** Timer B / F, default 64*T1 = 32 s */
    timeout: number;
};

export type SipAuth = { username: string; password: string };

export type SipUaOptions = {
    transport: SipTransport;
    /** next hop for every request */
    pbx: { host: string; port: number };
    /** host part of From/To/Request-URI */
    domain: string;
    auth?: SipAuth;
    userAgent?: string;
    timers?: Partial<SipTimers>;
};

export type InviteOptions = {
    /** Request-URI / To user (hotline, extension) */
    toUser: string;
    fromUser: string;
    fromDisplay?: string;
    /** SDP offer */
    sdp: string;
    /** extra headers (X-...) */
    headers?: Array<[string, string]>;
};

export type SipLogEntry = { dir: "in" | "out"; peer: RemoteInfo; message: SipMessage };

interface SipUaEvents {
    message: [entry: SipLogEntry];
    error: [error: unknown];
}

const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE";

export class SipUa extends EventEmitter<SipUaEvents> {
    readonly timers: SipTimers;
    private readonly calls = new Map<string, SipCall>();
    private readonly nonInvite = new Map<string, NonInviteTx>();
    /** responses to incoming requests, for retransmitted requests */
    private readonly responseCache = new Map<string, { data: Buffer; at: number }>();
    private started = false;

    constructor(readonly opts: SipUaOptions) {
        super();
        const t1 = opts.timers?.t1 ?? 500;
        this.timers = { t1, t2: opts.timers?.t2 ?? 4000, timeout: opts.timers?.timeout ?? 64 * t1 };
        opts.transport.onMessage((data, from) => this.onDatagram(data, from));
    }

    get local(): RemoteInfo {
        return this.opts.transport.local;
    }

    async start(): Promise<void> {
        if (this.started) return;
        await this.opts.transport.open();
        this.started = true;
    }

    async stop(): Promise<void> {
        for (const c of this.calls.values()) c.destroy();
        this.calls.clear();
        for (const tx of this.nonInvite.values()) tx.finish(null);
        this.nonInvite.clear();
        this.started = false;
        await this.opts.transport.close();
    }

    /** Send an INVITE; the returned call emits progress/answered/failed/ended. */
    invite(options: InviteOptions): SipCall {
        if (!this.started) throw new Error("SipUa not started");
        const call = new SipCall(this, options);
        this.calls.set(call.callId, call);
        call.once("terminated", () => this.calls.delete(call.callId));
        call.sendInvite();
        return call;
    }

    /** @internal */
    send(msg: SipMessage): void {
        const { host, port } = this.opts.pbx;
        this.sendTo(msg, { address: host, port });
    }

    /** @internal */
    sendTo(msg: SipMessage, peer: RemoteInfo): Buffer {
        const data = serializeMessage(msg);
        this.opts.transport.send(data, peer.address, peer.port);
        this.emit("message", { dir: "out", peer, message: msg });
        return data;
    }

    /** @internal non-INVITE client transaction; resolves with the final response or null on Timer F */
    request(req: SipRequest): Promise<SipResponse | null> {
        const branch = parseVia(req.headers.get("via") ?? "").params.branch;
        return new Promise((resolve) => {
            const tx = new NonInviteTx(this, req, (res) => {
                this.nonInvite.delete(branch);
                resolve(res);
            });
            this.nonInvite.set(branch, tx);
            tx.start();
        });
    }

    /** @internal Via for a new request */
    via(branch: string): string {
        const l = this.local;
        return `SIP/2.0/UDP ${hostPort(l.address, l.port)};branch=${branch};rport`;
    }

    /** @internal */
    contact(user: string): string {
        const l = this.local;
        return `<sip:${user}@${hostPort(l.address, l.port)};transport=udp>`;
    }

    /** @internal */
    commonHeaders(): Array<[string, string]> {
        return [
            ["Max-Forwards", "70"],
            ["User-Agent", this.opts.userAgent ?? "zca-sip-bridge/0.1"],
        ];
    }

    private onDatagram(data: Buffer, from: RemoteInfo) {
        if (data.length <= 4 && data.toString().trim() === "") return; // CRLF keep-alive
        let msg: SipMessage;
        try {
            msg = parseMessage(data);
        } catch (error) {
            this.emit("error", error);
            return;
        }
        this.emit("message", { dir: "in", peer: from, message: msg });
        try {
            if (msg.kind === "response") this.onResponse(msg);
            else this.onRequest(msg, from);
        } catch (error) {
            this.emit("error", error);
        }
    }

    private onResponse(res: SipResponse) {
        const via = res.headers.get("via");
        if (!via) return;
        const branch = parseVia(via).params.branch;
        const cseq = parseCSeq(res.headers.get("cseq"));
        if (cseq.method !== "INVITE") {
            this.nonInvite.get(branch)?.onResponse(res);
            return;
        }
        this.calls.get(res.headers.get("call-id") ?? "")?.onInviteResponse(res, branch);
    }

    private onRequest(req: SipRequest, from: RemoteInfo) {
        const viaBranch = parseVia(req.headers.get("via") ?? "SIP/2.0/UDP x").params.branch ?? "";
        const cacheKey = `${viaBranch}|${req.method}|${req.headers.get("call-id")}`;
        this.pruneCache();
        if (req.method !== "ACK") {
            const cached = this.responseCache.get(cacheKey);
            if (cached) {
                this.opts.transport.send(cached.data, from.address, from.port);
                return;
            }
        }
        const call = this.calls.get(req.headers.get("call-id") ?? "");
        let res: SipResponse | null;
        if (call) res = call.onRequest(req);
        else if (req.method === "OPTIONS") res = this.optionsResponse(req);
        else if (req.method === "ACK") res = null;
        else res = makeResponse(req, 481, "Call/Transaction Does Not Exist", { toTag: newTag() });
        if (res) {
            const data = this.sendTo(res, from);
            this.responseCache.set(cacheKey, { data, at: Date.now() });
        }
    }

    /** @internal */
    optionsResponse(req: SipRequest, toTag = newTag()): SipResponse {
        return makeResponse(req, 200, "OK", {
            toTag,
            headers: [
                ["Allow", ALLOW],
                ["Accept", "application/sdp"],
                ...this.commonHeaders().filter(([n]) => n !== "Max-Forwards"),
            ],
        });
    }

    private pruneCache() {
        const limit = Date.now() - Math.max(this.timers.timeout, 1000);
        for (const [k, v] of this.responseCache) if (v.at < limit) this.responseCache.delete(k);
    }
}

function hostPort(host: string, port: number): string {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

class NonInviteTx {
    private timerE: ReturnType<typeof setTimeout> | null = null;
    private timerF: ReturnType<typeof setTimeout> | null = null;
    private interval: number;
    private done = false;

    constructor(
        private readonly ua: SipUa,
        private readonly req: SipRequest,
        private readonly onDone: (res: SipResponse | null) => void,
    ) {
        this.interval = ua.timers.t1;
    }

    start() {
        this.ua.send(this.req);
        this.armE();
        this.timerF = setTimeout(() => this.finish(null), this.ua.timers.timeout);
    }

    private armE() {
        this.timerE = setTimeout(() => {
            if (this.done) return;
            this.ua.send(this.req);
            this.interval = Math.min(this.interval * 2, this.ua.timers.t2);
            this.armE();
        }, this.interval);
    }

    onResponse(res: SipResponse) {
        if (this.done) return;
        if (res.status < 200) {
            this.interval = this.ua.timers.t2;
            return;
        }
        this.finish(res);
    }

    finish(res: SipResponse | null) {
        if (this.done) return;
        this.done = true;
        if (this.timerE) clearTimeout(this.timerE);
        if (this.timerF) clearTimeout(this.timerF);
        this.onDone(res);
    }
}

export type SipCallState = "calling" | "proceeding" | "confirmed" | "terminating" | "terminated";

interface SipCallEvents {
    /** 1xx; `sdp` when the provisional response carries SDP (early media) */
    progress: [status: number, reason: string, sdp: string | null];
    answered: [sdp: string];
    /** final non-2xx, Timer B (408) or our CANCEL (487) */
    failed: [status: number, reason: string];
    /** a confirmed call ended */
    ended: [by: "local" | "remote", reason: string];
    /** the PBX sent a new offer (re-INVITE / UPDATE / ACK body); we answered with the same local SDP */
    reoffer: [sdp: string];
    terminated: [];
}

export class SipCall extends EventEmitter<SipCallEvents> {
    readonly callId: string;
    readonly localTag = newTag();
    private stateValue: SipCallState = "calling";
    private readonly requestUri: string;
    private readonly fromHeader: string;
    private readonly toHeader: string;
    private cseq = Math.floor(Math.random() * 10_000) + 1;
    private inviteSeq = 0;
    private inviteBranch = "";
    private invite: SipRequest | null = null;
    private authHeader: [string, string] | null = null;
    private authAttempts = 0;
    private nonceCount = new Map<string, number>();
    private timerA: ReturnType<typeof setTimeout> | null = null;
    private timerB: ReturnType<typeof setTimeout> | null = null;
    private cancelGuard: ReturnType<typeof setTimeout> | null = null;
    private timerAInterval = 0;
    private cancelWanted = false;
    private cancelSent = false;
    private remoteTag = "";
    private remoteTarget = "";
    private routeSet: string[] = [];
    private lastAck: SipRequest | null = null;
    private finalStatus = 0;
    private donePromise: Promise<void>;
    private resolveDone!: () => void;

    constructor(
        private readonly ua: SipUa,
        private readonly opts: InviteOptions,
    ) {
        super();
        const domain = ua.opts.domain;
        this.callId = newCallId(ua.local.address);
        this.requestUri = `sip:${opts.toUser}@${domain}`;
        this.fromHeader = formatNameAddr(opts.fromDisplay ?? "", `sip:${opts.fromUser}@${domain}`, {
            tag: this.localTag,
        });
        this.toHeader = formatNameAddr("", this.requestUri);
        this.donePromise = new Promise((r) => (this.resolveDone = r));
    }

    get state(): SipCallState {
        return this.stateValue;
    }

    /** SDP we offered (also used to answer re-INVITEs) */
    get localSdp(): string {
        return this.opts.sdp;
    }

    /** resolves once the call is terminated */
    get done(): Promise<void> {
        return this.donePromise;
    }

    /** @internal */
    sendInvite() {
        this.inviteSeq = this.cseq++;
        this.inviteBranch = newBranch();
        const headers: Array<[string, string]> = [
            ["Via", this.ua.via(this.inviteBranch)],
            ...this.ua.commonHeaders(),
            ["From", this.fromHeader],
            ["To", this.toHeader],
            ["Call-ID", this.callId],
            ["CSeq", `${this.inviteSeq} INVITE`],
            ["Contact", this.ua.contact(this.opts.fromUser)],
            ["Allow", ALLOW],
            ["Content-Type", "application/sdp"],
        ];
        if (this.authHeader) headers.push(this.authHeader);
        headers.push(...(this.opts.headers ?? []));
        this.invite = makeRequest("INVITE", this.requestUri, headers, this.opts.sdp);
        this.ua.send(this.invite);

        this.clearInviteTimers();
        this.timerAInterval = this.ua.timers.t1;
        const armA = () => {
            this.timerA = setTimeout(() => {
                if (this.stateValue !== "calling" || !this.invite) return;
                this.ua.send(this.invite);
                this.timerAInterval *= 2;
                armA();
            }, this.timerAInterval);
        };
        armA();
        this.timerB = setTimeout(() => {
            if (this.stateValue !== "calling") return;
            this.fail(408, "Request Timeout");
        }, this.ua.timers.timeout);
    }

    /** Hang up in whatever way the state calls for: CANCEL (not answered yet) or BYE. Resolves when terminated. */
    hangup(): Promise<void> {
        switch (this.stateValue) {
            case "calling":
                // RFC 3261 §9.1: no CANCEL before a provisional response; send it when one arrives
                this.cancelWanted = true;
                break;
            case "proceeding":
                this.cancelWanted = true;
                this.sendCancel();
                break;
            case "confirmed":
                void this.sendBye();
                break;
            default:
                break;
        }
        return this.donePromise;
    }

    /** @internal stop timers without signaling (UA shutdown) */
    destroy() {
        this.terminate();
    }

    /** @internal */
    onInviteResponse(res: SipResponse, branch: string) {
        const { seq } = parseCSeq(res.headers.get("cseq"));
        if (seq !== this.inviteSeq) return;
        const status = res.status;
        const toTag = parseNameAddr(res.headers.get("to") ?? "").params.tag ?? "";

        if (status >= 200 && status < 300) {
            if (this.lastAck && this.stateValue !== "calling" && this.stateValue !== "proceeding") {
                if (toTag === this.remoteTag) this.ua.send(this.lastAck); // 2xx retransmission
                return;
            }
            if (this.stateValue !== "calling" && this.stateValue !== "proceeding") return;
            this.clearInviteTimers();
            this.remoteTag = toTag;
            const contact = res.headers.get("contact");
            this.remoteTarget = contact ? parseNameAddr(contact).uri : this.requestUri;
            this.routeSet = res.headers.getAll("record-route").reverse();
            this.sendAck2xx();
            this.stateValue = "confirmed";
            if (this.cancelWanted) {
                // 2xx crossed our CANCEL: confirm then end it
                void this.sendBye("cancelled");
                return;
            }
            this.emit("answered", res.body);
            return;
        }

        if (branch !== this.inviteBranch) return;

        if (status < 200) {
            if (this.stateValue !== "calling" && this.stateValue !== "proceeding") return;
            if (this.timerA) clearTimeout(this.timerA);
            this.timerA = null;
            if (this.timerB) clearTimeout(this.timerB);
            this.timerB = null;
            this.stateValue = "proceeding";
            this.emit("progress", status, res.reason, res.body.trim() ? res.body : null);
            if (this.cancelWanted && !this.cancelSent) this.sendCancel();
            return;
        }

        // 3xx-6xx
        if (this.finalStatus) {
            this.sendAckNon2xx(res); // retransmitted final response
            return;
        }
        if (this.stateValue !== "calling" && this.stateValue !== "proceeding") return;
        this.finalStatus = status;
        this.sendAckNon2xx(res);
        this.clearInviteTimers();

        if ((status === 401 || status === 407) && !this.cancelWanted && this.tryAuth(res)) {
            this.finalStatus = 0;
            this.stateValue = "calling";
            this.sendInvite();
            return;
        }
        this.fail(status, res.reason);
    }

    private tryAuth(res: SipResponse): boolean {
        const auth = this.ua.opts.auth;
        if (!auth) return false;
        const name = res.status === 407 ? "proxy-authenticate" : "www-authenticate";
        let challenge: DigestChallenge | null = null;
        for (const v of res.headers.getAll(name)) {
            try {
                const c = parseChallenge(v);
                if (c.algorithm === "MD5" || c.algorithm === "MD5-SESS" || c.algorithm === "SHA-256") {
                    challenge = c;
                    break;
                }
            } catch {
                /* other scheme */
            }
        }
        if (!challenge) return false;
        // one try; one more when the server only says our nonce was stale
        if (this.authAttempts >= (challenge.stale ? 2 : 1)) return false;
        this.authAttempts++;
        const nc = (this.nonceCount.get(challenge.nonce) ?? 0) + 1;
        this.nonceCount.set(challenge.nonce, nc);
        const value = authorizationHeader({
            username: auth.username,
            password: auth.password,
            method: "INVITE",
            uri: this.requestUri,
            challenge,
            nc,
        });
        this.authHeader = [res.status === 407 ? "Proxy-Authorization" : "Authorization", value];
        return true;
    }

    private sendAckNon2xx(res: SipResponse) {
        if (!this.invite) return;
        const ack = makeRequest("ACK", this.requestUri, [
            ["Via", this.invite.headers.get("via") ?? this.ua.via(this.inviteBranch)],
            ["Max-Forwards", "70"],
            ["From", this.fromHeader],
            ["To", res.headers.get("to") ?? this.toHeader],
            ["Call-ID", this.callId],
            ["CSeq", `${this.inviteSeq} ACK`],
        ]);
        this.ua.send(ack);
    }

    private dialogRequest(method: string, seq: number, extra: Array<[string, string]> = [], body = ""): SipRequest {
        const headers: Array<[string, string]> = [
            ["Via", this.ua.via(newBranch())],
            ...this.ua.commonHeaders(),
            ...this.routeSet.map((r): [string, string] => ["Route", r]),
            ["From", this.fromHeader],
            ["To", `${this.toHeader};tag=${this.remoteTag}`],
            ["Call-ID", this.callId],
            ["CSeq", `${seq} ${method}`],
            ...extra,
        ];
        return makeRequest(method, this.remoteTarget || this.requestUri, headers, body);
    }

    private sendAck2xx() {
        this.lastAck = this.dialogRequest("ACK", this.inviteSeq);
        this.ua.send(this.lastAck);
    }

    private sendCancel() {
        if (this.cancelSent || !this.invite) return;
        this.cancelSent = true;
        const cancel = makeRequest("CANCEL", this.requestUri, [
            ["Via", this.invite.headers.get("via") ?? this.ua.via(this.inviteBranch)],
            ...this.ua.commonHeaders(),
            ["From", this.fromHeader],
            ["To", this.toHeader],
            ["Call-ID", this.callId],
            ["CSeq", `${this.inviteSeq} CANCEL`],
        ]);
        void this.ua.request(cancel);
        // the INVITE should now end with 487; don't wait forever if it never comes
        this.cancelGuard = setTimeout(() => {
            if (this.stateValue === "calling" || this.stateValue === "proceeding") this.fail(487, "Request Terminated");
        }, this.ua.timers.timeout);
    }

    private async sendBye(reason = "bye") {
        if (this.stateValue !== "confirmed") return;
        this.stateValue = "terminating";
        let res = await this.ua.request(this.dialogRequest("BYE", this.cseq++));
        if (res && (res.status === 401 || res.status === 407) && this.ua.opts.auth) {
            const name = res.status === 407 ? "proxy-authenticate" : "www-authenticate";
            const header = res.headers.get(name);
            if (header) {
                const challenge = parseChallenge(header);
                const value = authorizationHeader({
                    ...this.ua.opts.auth,
                    method: "BYE",
                    uri: this.remoteTarget || this.requestUri,
                    challenge,
                });
                const hn = res.status === 407 ? "Proxy-Authorization" : "Authorization";
                res = await this.ua.request(this.dialogRequest("BYE", this.cseq++, [[hn, value]]));
            }
        }
        this.emit("ended", "local", reason);
        this.terminate();
    }

    /** @internal in-dialog (or early) request from the PBX; returns the response to send */
    onRequest(req: SipRequest): SipResponse | null {
        const toTag = parseNameAddr(req.headers.get("to") ?? "").params.tag ?? "";
        if (req.method !== "ACK" && req.method !== "OPTIONS" && toTag && toTag !== this.localTag) {
            return makeResponse(req, 481, "Call/Transaction Does Not Exist");
        }
        const contactHdr: [string, string] = ["Contact", this.ua.contact(this.opts.fromUser)];
        switch (req.method) {
            case "BYE": {
                const was = this.stateValue;
                const res = makeResponse(req, 200, "OK");
                if (was === "confirmed" || was === "terminating") {
                    this.emit("ended", "remote", "bye");
                    this.terminate();
                } else if (was === "calling" || was === "proceeding") {
                    this.fail(487, "BYE before answer");
                }
                return res;
            }
            case "INVITE":
            case "UPDATE": {
                if (this.stateValue === "terminated" || this.stateValue === "terminating") {
                    return makeResponse(req, 481, "Call/Transaction Does Not Exist");
                }
                if (req.method === "INVITE" && this.stateValue !== "confirmed") {
                    return makeResponse(req, 491, "Request Pending");
                }
                if (req.body.trim()) this.emit("reoffer", req.body);
                // same SDP as offered (o= version unchanged): no media change on our side
                return makeResponse(req, 200, "OK", {
                    headers: [contactHdr, ["Allow", ALLOW], ["Content-Type", "application/sdp"]],
                    body: this.opts.sdp,
                });
            }
            case "ACK":
                if (req.body.trim()) this.emit("reoffer", req.body);
                return null;
            case "OPTIONS":
                return this.ua.optionsResponse(req, toTag ? undefined : newTag());
            case "INFO":
                return makeResponse(req, 200, "OK");
            default:
                return makeResponse(req, 501, "Not Implemented", { headers: [["Allow", ALLOW]] });
        }
    }

    private fail(status: number, reason: string) {
        if (this.stateValue === "terminated") return;
        this.emit("failed", status, reason);
        this.terminate();
    }

    private clearInviteTimers() {
        if (this.timerA) clearTimeout(this.timerA);
        if (this.timerB) clearTimeout(this.timerB);
        this.timerA = this.timerB = null;
    }

    private terminate() {
        if (this.stateValue === "terminated") return;
        this.stateValue = "terminated";
        this.clearInviteTimers();
        if (this.cancelGuard) clearTimeout(this.cancelGuard);
        this.cancelGuard = null;
        this.emit("terminated");
        this.resolveDone();
    }
}
