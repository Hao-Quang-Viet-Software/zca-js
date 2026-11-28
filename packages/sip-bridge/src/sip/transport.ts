/**
 * Datagram transport for SIP. Injectable so the UA can be tested without sockets.
 */
import { createSocket, type Socket } from "node:dgram";

export type RemoteInfo = { address: string; port: number };

export interface SipTransport {
    /** local address/port to advertise in Via/Contact (valid after `open`) */
    readonly local: RemoteInfo;
    open(): Promise<void>;
    send(data: Buffer, host: string, port: number): void;
    onMessage(listener: (data: Buffer, from: RemoteInfo) => void): void;
    close(): Promise<void>;
}

export class UdpTransport implements SipTransport {
    private socket: Socket | null = null;
    private readonly listeners: Array<(data: Buffer, from: RemoteInfo) => void> = [];
    private bound: RemoteInfo;

    constructor(
        private readonly host: string,
        private readonly port = 0,
    ) {
        this.bound = { address: host, port };
    }

    get local(): RemoteInfo {
        return this.bound;
    }

    async open(): Promise<void> {
        if (this.socket) return;
        const sock = createSocket({ type: this.host.includes(":") ? "udp6" : "udp4" });
        this.socket = sock;
        sock.on("message", (msg, rinfo) => {
            for (const l of this.listeners) l(msg, { address: rinfo.address, port: rinfo.port });
        });
        await new Promise<void>((resolve, reject) => {
            sock.once("error", reject);
            sock.bind(this.port, this.host, () => {
                sock.off("error", reject);
                resolve();
            });
        });
        // keep running on ICMP errors etc.; the UA's timers handle loss
        sock.on("error", () => {});
        const a = sock.address();
        this.bound = { address: this.host, port: a.port };
    }

    send(data: Buffer, host: string, port: number): void {
        this.socket?.send(data, port, host);
    }

    onMessage(listener: (data: Buffer, from: RemoteInfo) => void): void {
        this.listeners.push(listener);
    }

    async close(): Promise<void> {
        const s = this.socket;
        this.socket = null;
        if (s) await new Promise<void>((r) => s.close(() => r()));
    }
}
