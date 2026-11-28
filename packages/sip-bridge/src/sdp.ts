/**
 * SDP offer (Opus 16 kHz content in the RFC 7587 48 kHz clock + telephone-event) and answer parsing.
 */
import { randomInt } from "node:crypto";

export const OPUS_PT = 111;
export const DTMF_PT = 101;

export type SdpOfferOptions = {
    /** address the PBX should send RTP to */
    address: string;
    port: number;
    /** o= session id, random by default */
    sessionId?: number;
    sessionName?: string;
};

export function buildOffer(o: SdpOfferOptions): string {
    const ip = o.address.includes(":") ? "IP6" : "IP4";
    const sid = o.sessionId ?? randomInt(1, 2 ** 31);
    return (
        [
            "v=0",
            `o=zca-bridge ${sid} ${sid} IN ${ip} ${o.address}`,
            `s=${o.sessionName ?? "zalo-call"}`,
            `c=IN ${ip} ${o.address}`,
            "t=0 0",
            `m=audio ${o.port} RTP/AVP ${OPUS_PT} ${DTMF_PT}`,
            `a=rtpmap:${OPUS_PT} opus/48000/2`,
            `a=fmtp:${OPUS_PT} maxplaybackrate=16000;sprop-maxcapturerate=16000;stereo=0;useinbandfec=1`,
            `a=rtpmap:${DTMF_PT} telephone-event/8000`,
            `a=fmtp:${DTMF_PT} 0-16`,
            "a=ptime:20",
            "a=sendrecv",
        ].join("\r\n") + "\r\n"
    );
}

export type SdpAnswer = {
    /** where to send RTP */
    address: string;
    port: number;
    /** payload type the answer uses for opus (null: no opus in the answer) */
    opusPt: number | null;
    /** payload type for telephone-event (null: none) */
    dtmfPt: number | null;
    /** payload types listed on the m= line, in preference order */
    payloads: number[];
    ptime: number | null;
    direction: "sendrecv" | "sendonly" | "recvonly" | "inactive";
    /** fmtp per payload type */
    fmtp: Record<number, string>;
};

/** Parse the first audio m= section of an SDP answer. Throws when there is none or it is rejected (port 0). */
export function parseAnswer(sdp: string): SdpAnswer {
    const lines = sdp.split(/\r?\n/).map((l) => l.trim());
    let sessionAddr = "";
    let sessionDir: SdpAnswer["direction"] = "sendrecv";
    let inAudio = false;
    let seenAudio = false;
    let mediaAddr = "";
    let port = -1;
    let payloads: number[] = [];
    let ptime: number | null = null;
    let dir: SdpAnswer["direction"] | null = null;
    const rtpmap: Record<number, string> = {};
    const fmtp: Record<number, string> = {};

    for (const line of lines) {
        if (line.length < 2 || line[1] !== "=") continue;
        const type = line[0];
        const value = line.slice(2);
        if (type === "m") {
            if (seenAudio) break; // only the first audio section
            const m = /^(\w+)\s+(\d+)(?:\/\d+)?\s+(\S+)\s*(.*)$/.exec(value);
            inAudio = !!m && m[1] === "audio";
            if (m && inAudio) {
                seenAudio = true;
                port = Number(m[2]);
                payloads = m[4]
                    .split(/\s+/)
                    .filter(Boolean)
                    .map(Number)
                    .filter((n) => Number.isInteger(n));
            }
            continue;
        }
        if (type === "c") {
            const m = /^IN\s+IP[46]\s+([^\s/]+)/.exec(value);
            if (!m) continue;
            if (inAudio) mediaAddr = m[1];
            else if (!seenAudio) sessionAddr = m[1];
            continue;
        }
        if (type !== "a") continue;
        const d = /^(sendrecv|sendonly|recvonly|inactive)$/.exec(value);
        if (d) {
            if (inAudio) dir = d[1] as SdpAnswer["direction"];
            else if (!seenAudio) sessionDir = d[1] as SdpAnswer["direction"];
            continue;
        }
        if (!inAudio) continue;
        let m = /^rtpmap:(\d+)\s+([^/\s]+)\/(\d+)/.exec(value);
        if (m) {
            rtpmap[Number(m[1])] = `${m[2].toLowerCase()}/${m[3]}`;
            continue;
        }
        m = /^fmtp:(\d+)\s+(.*)$/.exec(value);
        if (m) {
            fmtp[Number(m[1])] = m[2];
            continue;
        }
        m = /^ptime:(\d+)/.exec(value);
        if (m) ptime = Number(m[1]);
    }

    if (!seenAudio) throw new Error("SDP answer has no audio section");
    if (port === 0) throw new Error("SDP answer rejected the audio stream (port 0)");
    const address = mediaAddr || sessionAddr;
    if (!address) throw new Error("SDP answer has no connection address");

    const find = (name: string) => payloads.find((pt) => rtpmap[pt]?.startsWith(name + "/")) ?? null;
    return {
        address,
        port,
        opusPt: find("opus"),
        dtmfPt: find("telephone-event"),
        payloads,
        ptime,
        direction: dir ?? sessionDir,
        fmtp,
    };
}
