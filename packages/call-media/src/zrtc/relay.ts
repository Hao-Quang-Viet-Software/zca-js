// Ported from VN-Linux-Family/zalo-for-linux native/engines/zcall (BSD-3-Clause,
// Copyright (c) 2024-now doandat943 and Việt Nam Linux Family). See THIRD_PARTY_NOTICES.md.
// Source: native-engine/backends/zrtc-media.js (1-1 relay path: prepare / _initZrtp / ring ping /
// start / _sendPing / _sendStatus / _sendEndCall / _onUdpMessage / endCallIsPeer / stop).
// Not ported: P2P, ChangeAddress / network-change recovery, RTCP feedback, video, group calls.

/**
 * UDP client of the Zalo 1-1 media relay (ZRTP over UDP, port 4200).
 *
 *   connect()   InitZRTP to every server; each answers (type 2) with a token; the fastest wins.
 *               Until select(), Ping every 6 s every server that gave a token (ring ping).
 *   select()    the peer answered / we answered: keep that server, EndCall the others, Ping it
 *               at once and every 6 s, ReqForward status (sub 10) every 1 s, sub 8 once at 200 ms.
 *   close()     EndCall to every server that answered, then close the socket.
 */

import { createSocket as dgramCreateSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import type { MediaServer } from "../types.js";
import {
    COMMANDS,
    MSG_TYPES,
    REQ_FORWARD_START_PAYLOAD,
    buildEndCallPacket,
    buildInitZrtpPacket,
    buildPingPacket,
    buildReqForwardPacket,
    reqForwardStatus,
    unwrapPacket,
    wrapMediaPacket,
} from "./packet.js";
import type { ControlPacket } from "./packet.js";

export type RemoteInfo = { address: string; port: number };

/** The part of `dgram.Socket` the relay client uses (tests inject a fake or a loopback socket). */
export interface UdpSocketLike {
    send(msg: Uint8Array, port: number, address: string, callback?: (error: Error | null) => void): void;
    on(event: "message", listener: (msg: Buffer, rinfo: RemoteInfo) => void): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
    close(callback?: () => void): unknown;
}

export type CreateSocket = () => UdpSocketLike;

export type Logger = (...args: unknown[]) => void;

export type RelayServer = { host: string; port: number; raw: MediaServer };

export type RelayReply = {
    server: RelayServer;
    token: number;
    rttMs: number;
    /** our address as the server saw it, "ip|port" */
    publicAddr?: string;
};

export type RelayClientOptions = {
    role: "caller" | "callee";
    callId: number;
    localUid: number;
    peerUid: number;
    sessId: string;
    servers: MediaServer[];
    createSocket?: CreateSocket;
    log?: Logger;
    /** Ping period, default 6000 ms */
    pingMs?: number;
    /** give up on InitZRTP after this long without an accepting answer, default 3000 ms */
    timeoutMs?: number;
    /** InitZRTP resend period while nobody answered, default 1000 ms */
    initRetryMs?: number;
    /** after the first answer, wait this long for the other servers, default 600 ms */
    initWaitMs?: number;
    /** ReqForward status period, default 1000 ms */
    statusMs?: number;
    /** no audio from the peer for this long after select(): 'timeout', default 20000 ms; 0 disables */
    mediaTimeoutMs?: number;
    now?: () => number;
};

export interface RelayClientEvents {
    /** media from the server: message type (4 = audio) and the payload after the type byte */
    media: [msgType: number, payload: Buffer, rinfo: RemoteInfo];
    /** a control packet we do not handle ourselves (Ping / ReqForward replies...) */
    control: [packet: ControlPacket, rinfo: RemoteInfo];
    /** the active server says the call ended (peer hung up) */
    peerEnd: [];
    /** no audio from the peer for mediaTimeoutMs */
    timeout: [];
    error: [error: Error];
}

export function parseHostPort(addr: unknown): { host: string; port: number } | null {
    if (!addr || typeof addr !== "string") return null;
    if (addr.startsWith("[")) return null; // IPv6: udp4 only for now
    const i = addr.lastIndexOf(":");
    if (i <= 0) return null;
    const host = addr.slice(0, i);
    const port = Number(addr.slice(i + 1));
    if (!Number.isInteger(port) || port <= 0 || port > 0xffff) return null;
    return { host, port };
}

/**
 * A type 2 EndCall is the peer hanging up only when it comes from the server in use and for this
 * call: acks of the EndCall we sent to the other probed servers come back on the same socket.
 */
export function endCallIsPeer(
    packet: ControlPacket,
    rinfo: RemoteInfo,
    activeServer: RelayServer | null,
    callId: number,
): boolean {
    if (packet.cmd !== COMMANDS.END_CALL) return false;
    if (!activeServer || rinfo.address !== activeServer.host || rinfo.port !== activeServer.port) return false;
    const got = (packet.callId ?? 0) >>> 0;
    const ours = (callId || 0) >>> 0;
    return !(got && ours && got !== ours);
}

const key = (s: { host: string; port: number }) => `${s.host}:${s.port}`;

export class RelayClient extends EventEmitter<RelayClientEvents> {
    readonly servers: RelayServer[];
    private readonly opts: Required<Omit<RelayClientOptions, "createSocket" | "log">>;
    private readonly createSocketFn: CreateSocket;
    private readonly log: Logger;
    private socket: UdpSocketLike | null = null;
    private readonly timers = new Set<ReturnType<typeof setTimeout>>();
    private readonly intervals = new Set<ReturnType<typeof setInterval>>();
    private replies: RelayReply[] = [];
    private refusals: { server: RelayServer; res: number }[] = [];
    private readonly ended = new Set<string>();
    private ringPing: ReturnType<typeof setInterval> | null = null;
    private onInitReply: (() => void) | null = null;
    private abortInit: (() => void) | null = null;
    private initSentAt = 0;
    private fwdSeq = 1;
    private rxSecond = 0;
    private lastAudioRxAt = 0;
    private closed = false;
    active: RelayServer | null = null;
    token = 0;
    selected = false;
    readonly counters = { txPackets: 0, txBytes: 0, rxPackets: 0, rxBytes: 0, sendErrors: 0 };

    constructor(options: RelayClientOptions) {
        super();
        const { createSocket, log, ...rest } = options;
        this.opts = {
            pingMs: 6000,
            timeoutMs: 3000,
            initRetryMs: 1000,
            initWaitMs: 600,
            statusMs: 1000,
            mediaTimeoutMs: 20000,
            now: () => Date.now(),
            ...rest,
        };
        this.createSocketFn = createSocket ?? (() => dgramCreateSocket("udp4"));
        this.log = log ?? (() => {});
        this.servers = [];
        for (const raw of options.servers) {
            const hp = parseHostPort(raw.rtpaddr);
            if (hp && !this.servers.some((s) => key(s) === key(hp))) this.servers.push({ ...hp, raw });
        }
    }

    /** InitZRTP to every server; resolves with the fastest accepting answer, rejects when none. */
    connect(): Promise<RelayReply> {
        if (this.closed) return Promise.reject(new Error("relay client closed"));
        if (!this.servers.length) return Promise.reject(new Error("no usable IPv4 media server"));
        this.openSocket();
        const packet = buildInitZrtpPacket({
            role: this.opts.role,
            uid: this.opts.localUid,
            peerUid: this.opts.peerUid,
            callId: this.opts.callId,
            sessId: this.opts.sessId,
        });
        this.replies = [];
        this.refusals = [];
        return new Promise<RelayReply>((resolve, reject) => {
            let done = false;
            let waiting: ReturnType<typeof setTimeout> | null = null;
            const send = () => {
                this.initSentAt = this.opts.now();
                for (const s of this.servers) {
                    if (!this.replies.some((r) => r.server === s)) this.send(packet, s, "InitZRTP");
                }
            };
            const finish = () => {
                if (done) return;
                done = true;
                this.onInitReply = null;
                this.abortInit = null;
                this.clear(retry);
                if (waiting) this.clear(waiting);
                if (this.closed) return reject(new Error("relay client closed"));
                if (!this.replies.length) {
                    const why = this.refusals.length
                        ? `every server refused InitZRTP (res ${this.refusals.map((r) => r.res).join(", ")})`
                        : "no media server answered InitZRTP";
                    this.log(`relay: ${why}`);
                    return reject(new Error(why));
                }
                const best = this.replies.reduce((a, b) => (b.rttMs < a.rttMs ? b : a));
                this.active = best.server;
                this.token = best.token;
                this.log(
                    `relay: ${this.replies.length}/${this.servers.length} servers answered, best rtt ${best.rttMs} ms`,
                );
                this.startRingPing();
                resolve(best);
            };
            this.onInitReply = () => {
                if (this.replies.length + this.refusals.length >= this.servers.length) return finish();
                if (this.replies.length && !waiting) waiting = this.later(finish, this.opts.initWaitMs);
            };
            this.abortInit = finish;
            const retry = this.every(() => {
                if (!this.replies.length) send();
            }, this.opts.initRetryMs);
            this.later(() => {
                if (!this.replies.length) finish();
            }, this.opts.timeoutMs);
            send();
        });
    }

    /**
     * Keep the server the call uses (the callee: the caller's; the caller: the one the peer chose,
     * `rtpaddr` of its answer) and start pinging it. Unknown `rtpaddr`: keep the fastest.
     */
    select(rtpaddr?: string | null): RelayServer {
        if (this.closed) throw new Error("relay client closed");
        if (!this.active) throw new Error("connect() first");
        this.stopRingPing();
        const want = parseHostPort(rtpaddr);
        const match = want && this.replies.find((r) => key(r.server) === key(want));
        if (match) {
            this.active = match.server;
            this.token = match.token;
        } else if (want) {
            this.log("relay: peer chose a server we have no token for; keeping ours");
        }
        for (const r of this.replies) if (r.server !== this.active) this.sendEndCall(r.server, r.token);
        this.selected = true;
        this.lastAudioRxAt = this.opts.now();
        this.sendPing();
        this.every(() => this.sendPing(), this.opts.pingMs);
        this.every(() => this.sendStatus(), this.opts.statusMs);
        this.later(() => this.sendForward(8, REQ_FORWARD_START_PAYLOAD, 0), 200);
        if (this.opts.mediaTimeoutMs > 0) {
            this.every(
                () => {
                    if (this.opts.now() - this.lastAudioRxAt > this.opts.mediaTimeoutMs) {
                        this.log("relay: no audio from peer");
                        this.lastAudioRxAt = this.opts.now(); // once per period
                        this.emit("timeout");
                    }
                },
                Math.min(2000, this.opts.mediaTimeoutMs),
            );
        }
        return this.active;
    }

    /** Send one SRTP audio packet (type 3 + token). */
    sendAudio(srtp: Uint8Array): boolean {
        if (!this.active || !this.selected || this.closed) return false;
        this.send(
            wrapMediaPacket({ msgType: MSG_TYPES.AUDIO_RTP, token: this.token, payload: srtp }),
            this.active,
            "audio",
        );
        return true;
    }

    /** The engine calls this for every audio packet that authenticated (status count + media timeout). */
    noteAudioReceived(): void {
        this.rxSecond++;
        this.lastAudioRxAt = this.opts.now();
    }

    /** EndCall to every server that answered, then close the socket. Safe to call twice. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.abortInit?.();
        this.stopRingPing();
        for (const t of this.timers) clearTimeout(t);
        for (const t of this.intervals) clearInterval(t);
        this.timers.clear();
        this.intervals.clear();
        const sock = this.socket;
        if (!sock) return;
        const sends: Promise<void>[] = [];
        if (this.active && this.token) sends.push(this.sendEndCall(this.active, this.token));
        for (const r of this.replies) sends.push(this.sendEndCall(r.server, r.token));
        await Promise.race([Promise.all(sends), new Promise((r) => setTimeout(r, 200))]);
        this.socket = null;
        await new Promise<void>((resolve) => {
            try {
                sock.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }

    get repliesReceived(): readonly RelayReply[] {
        return this.replies;
    }

    private openSocket() {
        if (this.socket) return;
        const sock = this.createSocketFn();
        sock.on("message", (msg, rinfo) => this.onMessage(msg, rinfo));
        sock.on("error", (err) => {
            this.log("relay: socket error:", err.message);
            if (this.listenerCount("error")) this.emit("error", err);
        });
        this.socket = sock;
    }

    private send(packet: Buffer, server: RelayServer, what: string): Promise<void> {
        const sock = this.socket;
        if (!sock) return Promise.resolve();
        this.counters.txPackets++;
        this.counters.txBytes += packet.length;
        return new Promise((resolve) => {
            try {
                sock.send(packet, server.port, server.host, (err) => {
                    if (err) {
                        this.counters.sendErrors++;
                        this.log(`relay: ${what} send error:`, err.message);
                    }
                    resolve();
                });
            } catch (err) {
                this.counters.sendErrors++;
                this.log(`relay: ${what} send error:`, (err as Error).message);
                resolve();
            }
        });
    }

    private sendPing() {
        if (!this.active) return;
        this.send(
            buildPingPacket({ uid: this.opts.localUid, token: this.token, sessId: this.opts.sessId }),
            this.active,
            "Ping",
        );
    }

    private sendForward(subCmd: number, payload: Uint8Array, seq: number) {
        if (!this.active) return;
        const pkt = buildReqForwardPacket({ uid: this.opts.localUid, token: this.token, seq, subCmd, payload });
        this.send(pkt, this.active, "ReqForward");
    }

    private sendStatus() {
        const rx = this.rxSecond;
        this.rxSecond = 0;
        this.sendForward(10, reqForwardStatus(rx), this.fwdSeq++);
    }

    private sendEndCall(server: RelayServer, token: number): Promise<void> {
        const k = key(server);
        if (this.ended.has(k)) return Promise.resolve();
        this.ended.add(k);
        return this.send(
            buildEndCallPacket({ uid: this.opts.localUid, token, callId: this.opts.callId }),
            server,
            "EndCall",
        );
    }

    private startRingPing() {
        this.stopRingPing();
        if (!this.replies.length) return;
        this.ringPing = this.every(() => {
            for (const r of this.replies) {
                if (this.ended.has(key(r.server))) continue;
                this.send(
                    buildPingPacket({ uid: this.opts.localUid, token: r.token, sessId: this.opts.sessId }),
                    r.server,
                    "Ping",
                );
            }
        }, this.opts.pingMs);
    }

    private stopRingPing() {
        if (this.ringPing) this.clear(this.ringPing);
        this.ringPing = null;
    }

    private onMessage(msg: Buffer, rinfo: RemoteInfo) {
        if (this.closed) return;
        this.counters.rxPackets++;
        this.counters.rxBytes += msg.length;
        const server = this.servers.find((s) => s.host === rinfo.address && s.port === rinfo.port);
        if (!server) return; // only our relay servers (P2P from the peer is not supported)
        const p = unwrapPacket(msg);
        if (!p) return;
        if (p.isMedia) {
            if (!p.truncated) this.emit("media", p.msgType, p.payload, rinfo);
            return;
        }
        if (!("cmd" in p) || p.cmd === undefined || p.msgType !== MSG_TYPES.SERVER_REPLY) return;
        const cp = p as ControlPacket;
        if (cp.cmd === COMMANDS.INIT_CALL_CALLER || cp.cmd === COMMANDS.INIT_CALL_CALLEE) {
            if (this.replies.some((r) => r.server === server)) return;
            if (cp.res !== 0 || cp.serverToken === undefined) {
                if (this.refusals.some((r) => r.server === server)) return;
                this.log("relay: InitZRTP refused by", key(server), "res", cp.res);
                this.refusals.push({ server, res: cp.res ?? -1 });
            } else {
                this.replies.push({
                    server,
                    token: cp.serverToken,
                    rttMs: this.opts.now() - this.initSentAt,
                    publicAddr: cp.publicAddr,
                });
            }
            this.onInitReply?.();
            return;
        }
        if (cp.cmd === COMMANDS.END_CALL) {
            if (this.selected && endCallIsPeer(cp, rinfo, this.active, this.opts.callId)) {
                this.log("relay: EndCall from the active server");
                this.emit("peerEnd");
            }
            return;
        }
        this.emit("control", cp, rinfo);
    }

    private later(fn: () => void, ms: number) {
        const t = setTimeout(() => {
            this.timers.delete(t);
            fn();
        }, ms);
        this.timers.add(t);
        return t;
    }

    private every(fn: () => void, ms: number) {
        const t = setInterval(fn, ms);
        this.intervals.add(t);
        return t;
    }

    private clear(t: ReturnType<typeof setTimeout>) {
        clearTimeout(t);
        clearInterval(t);
        this.timers.delete(t);
        this.intervals.delete(t);
    }
}
