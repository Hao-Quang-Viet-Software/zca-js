// Live SIGNALING PoC for the voice call fork. TEST ACCOUNT ONLY ("Ẩn danh"), approved per run.
//
// Rules enforced here (manager conditions, card #3810):
//  1. egress check first: the IP seen through the proxy must equal POC_EXPECTED_IP, else stop before login;
//     every TCP connection is forced to the proxy host (fail-closed guard on net.Socket#connect)
//  2. signaling only: no media, no UDP; cookie/imei stay in RAM, never printed or written
//  3. only the peer named by POC_PEER_UID / POC_PEER_PHONE is called or answered
//  4. at most POC_MAX_CALLS (default 3, hard cap 5) call attempts, >= 60 s apart
//  5. any Zalo error / warning / captcha / socket close => stop at once
//  6. after login the masked account name is printed and the run waits for an operator confirmation
//     (POC_CONFIRM_FILE containing "yes"); "no" / anything else / 5 min => logout + stop, no lookup, no listener
//
// Usage (secrets come from a file sent with `hcc file send --secret`, never from the command line):
//   POC_SECRET_FILE=/path/proxy.env node poc.mjs [incoming|outgoing|both]
// proxy.env: PROXY_URL=socks5h://user:pass@host:port (or http://...)  EXPECTED_IP=1.2.3.4
// Other env: POC_PEER_UID or POC_PEER_PHONE (required), POC_MAX_CALLS, POC_LOG (redacted JSONL), POC_QR (png path),
//   POC_CONFIRM_FILE (required; must NOT exist at start)

import { createHash } from "node:crypto";
import { readFileSync, appendFileSync, writeFileSync, existsSync } from "node:fs";
import net from "node:net";
import { execFile } from "node:child_process";
import fetch from "node-fetch";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { Zalo, LoginQRCallbackEventType } from "../../dist/index.js";

const MODE = process.argv[2] ?? "both";
const MAX_CALLS = Math.min(5, Math.max(1, Number(process.env.POC_MAX_CALLS ?? 3)));
const GAP_MS = 60_000;
const RUN_LIMIT_MS = 20 * 60_000;
const LOG = process.env.POC_LOG ?? `./poc-${Date.now()}.jsonl`;
const QR = process.env.POC_QR ?? "./poc-qr.png";
const CONFIRM_FILE = process.env.POC_CONFIRM_FILE;
const CONFIRM_MS = 5 * 60_000;
const OPUS_CODEC = '[{"dynamicFptime":0,"frmPtime":20,"name":"opus/16000/1","payload":112}]\n';

// ---------- redacted logging ----------
const h = (v) => (v == null || v === "" ? v : "#" + createHash("sha256").update(String(v)).digest("hex").slice(0, 8));
function shape(v, depth = 0) {
    if (v == null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < 1000 ? v : `<num:${String(v).length}>`;
    if (typeof v === "string") {
        if (/^-?\d{1,3}$/.test(v)) return v;
        if (v.length && /^[\[{]/.test(v.trim()) && depth < 4) {
            try {
                return { json: shape(JSON.parse(v), depth + 1) };
            } catch {
                /* not json */
            }
        }
        return `<str:${v.length}>`;
    }
    if (Array.isArray(v)) return depth > 4 ? `<arr:${v.length}>` : v.slice(0, 5).map((x) => shape(x, depth + 1));
    if (depth > 4) return "<obj>";
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
}
function log(kind, data = {}) {
    const line = JSON.stringify({ t: new Date().toISOString(), kind, ...data });
    appendFileSync(LOG, line + "\n");
    console.log(line);
}
// keeps the first letter of each word: "Ẩn Danh" -> "Ẩ* D***"
function maskName(name) {
    return String(name ?? "")
        .normalize("NFC")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => [...w].map((c, i) => (i === 0 ? c : "*")).join(""))
        .join(" ");
}
// "yes" only when the file says exactly yes; a missing/empty file keeps waiting until the deadline
async function waitConfirm(file, ms, poll = 500) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        let v = "";
        try {
            v = readFileSync(file, "utf8").trim().toLowerCase();
        } catch {
            /* not there yet */
        }
        if (v === "yes") return "yes";
        if (v) return "no";
        await new Promise((r) => setTimeout(r, poll));
    }
    return "timeout";
}
function stop(reason, code = 1) {
    log("stop", { reason });
    process.exit(code);
}

// ---------- secrets + proxy ----------
function readSecrets() {
    const file = process.env.POC_SECRET_FILE;
    if (!file) stop("POC_SECRET_FILE missing");
    const env = Object.fromEntries(
        readFileSync(file, "utf8")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith("#") && l.includes("="))
            .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
    );
    if (!env.PROXY_URL || !env.EXPECTED_IP) stop("PROXY_URL / EXPECTED_IP missing in secret file");
    return env;
}

const secrets = readSecrets();
const proxyUrl = new URL(secrets.PROXY_URL);
const proxyHost = proxyUrl.hostname;
const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol.startsWith("socks") ? 1080 : 8080));
const agent = proxyUrl.protocol.startsWith("socks") ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);

// fail-closed: the process may only open TCP connections to the proxy
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    // net.connect() passes its normalized [options, cb] array as the first argument
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const o = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
    if (o.path) return origConnect.apply(this, args); // unix sockets (none expected)
    const host = o.host ?? "localhost";
    if (String(host) !== proxyHost || Number(o.port) !== proxyPort) {
        log("blocked_direct_connection", { host: h(host), port: o.port });
        stop("direct connection attempt (not via proxy)");
    }
    return origConnect.apply(this, args);
};
globalThis.fetch = () => stop("global fetch used (not via proxy)");

const proxiedFetch = (url, options = {}) => fetch(url, { ...options, agent });

// ---------- step 1: egress IP ----------
async function checkEgress() {
    let ip;
    try {
        const res = await proxiedFetch("https://api.ipify.org?format=json", { timeout: 15_000 });
        ip = (await res.json()).ip;
    } catch (e) {
        stop("proxy error during egress check: " + (e?.code ?? "unknown"));
    }
    const match = ip === secrets.EXPECTED_IP;
    log("egress_check", { match });
    if (!match) stop("egress IP mismatch: not logging in");
}

// ---------- main ----------
let attempts = 0;
let lastAttempt = 0;
const canAttempt = () => attempts < MAX_CALLS && Date.now() - lastAttempt >= GAP_MS;
const markAttempt = () => {
    attempts++;
    lastAttempt = Date.now();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function guarded(name, fn) {
    try {
        const res = await fn();
        log("api_ok", { api: name, response: shape(res) });
        return res;
    } catch (e) {
        log("api_error", { api: name, code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 120) });
        stop(`Zalo error on ${name}`);
    }
}

async function main() {
    setTimeout(() => stop("run time limit"), RUN_LIMIT_MS).unref();
    if (!process.env.POC_PEER_UID && !process.env.POC_PEER_PHONE) stop("POC_PEER_UID or POC_PEER_PHONE required");
    if (!CONFIRM_FILE) stop("POC_CONFIRM_FILE required");
    if (existsSync(CONFIRM_FILE)) stop("POC_CONFIRM_FILE already exists (stale confirmation)");
    await checkEgress();

    const zalo = new Zalo({
        selfListen: false,
        checkUpdate: false,
        logging: false,
        enableVoiceCall: true, // only inside this script
        agent,
        polyfill: proxiedFetch,
    });

    let maskedName = "";
    const api = await zalo.loginQR(
        { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        (event) => {
            if (event.type === LoginQRCallbackEventType.QRCodeGenerated) {
                writeFileSync(QR, Buffer.from(event.data.image, "base64"));
                log("qr_ready", { file: QR });
                execFile("open", [QR], () => {});
            } else if (event.type === LoginQRCallbackEventType.QRCodeExpired) {
                stop("QR expired");
            } else if (event.type === LoginQRCallbackEventType.QRCodeDeclined) {
                stop("QR declined on phone");
            } else if (event.type === LoginQRCallbackEventType.QRCodeScanned) {
                maskedName = maskName(event.data.display_name);
                log("qr_scanned", { account: maskedName });
            }
            // GotLoginInfo: credentials stay inside zca-js (RAM), nothing logged or saved
        },
    ).catch((e) => stop("login failed: " + String(e?.message ?? e).slice(0, 120)));
    log("logged_in", { uid: h(api.getOwnId()), account: maskedName });

    // the right account? nothing is looked up and no listener runs before the operator says yes
    log("confirm_wait", { account: maskedName, hint: "operator: write yes / no to POC_CONFIRM_FILE (5 min)" });
    const answer = maskedName ? await waitConfirm(CONFIRM_FILE, CONFIRM_MS) : "no name from Zalo";
    log("confirm", { answer });
    if (answer !== "yes") {
        await guarded("logout", () => api.logout());
        stop("account not confirmed: " + answer);
    }

    let peerId = process.env.POC_PEER_UID;
    if (!peerId) {
        const found = await guarded("findUser", () => api.findUser(process.env.POC_PEER_PHONE));
        peerId = String(found?.uid ?? "");
        if (!peerId) stop("peer not found");
    }
    log("peer", { peer: h(peerId) });

    const events = [];
    api.listener.on("call_event", (e) => {
        events.push(e);
        log("call_event", { act: e.act, callId: h(e.callId), peer: h(e.peerId), isVideo: e.isVideo, data: shape(e.data) });
    });
    api.listener.on("error", () => stop("listener error"));
    api.listener.on("closed", (code) => stop("listener closed " + code));
    api.listener.on("disconnected", (code) => stop("listener disconnected " + code));
    api.listener.start();
    await new Promise((r) => api.listener.once("connected", r));
    log("listening");

    if (MODE === "incoming" || MODE === "both") await incomingTest(api, peerId, events);
    if (MODE === "outgoing" || MODE === "both") await outgoingTest(api, peerId, events);

    await guarded("logout", () => api.logout());
    stop("done", 0);
}

// incoming: the designated peer calls us -> ringCall -> after 5 s declineCall
async function incomingTest(api, peerId, events) {
    log("incoming_wait", { hint: "call the test account from the designated peer now (3 min)" });
    const deadline = Date.now() + 3 * 60_000;
    while (Date.now() < deadline) {
        const req = events.find((e) => e.act === "request" && !e._handled);
        if (req) {
            req._handled = true;
            if (req.peerId !== peerId) {
                log("incoming_ignored", { reason: "not the designated peer" });
                continue;
            }
            if (!canAttempt()) {
                log("incoming_ignored", { reason: "limit or < 60 s since last attempt" });
                continue;
            }
            markAttempt();
            await guarded("ringCall", () => api.ringCall(req.peerId, req.callId));
            await sleep(5000);
            await guarded("declineCall", () => api.declineCall(req.peerId, req.callId, String(req.data.session ?? "")));
            await sleep(5000);
            return;
        }
        await sleep(500);
    }
    log("incoming_timeout");
}

// outgoing: requestCall -> sendCallRequest (relay from the response) -> ring ~15 s -> cancelCall
async function outgoingTest(api, peerId, events) {
    while (!canAttempt()) {
        if (attempts >= MAX_CALLS) return log("outgoing_skipped", { reason: "call limit" });
        await sleep(1000);
    }
    markAttempt();
    const r = await guarded("requestCall", () => api.requestCall(peerId));
    const servers = Array.isArray(r.servers) ? r.servers : [];
    const session = String(r.sessId ?? r.session ?? "");
    if (servers[0]?.rtpaddr && session) {
        await guarded("sendCallRequest", () =>
            api.sendCallRequest(peerId, {
                callId: r.callId,
                session,
                rtpAddress: servers[0].rtpaddr,
                rtcpAddress: servers[0].rtcpaddr ?? servers[0].rtpaddr,
                codec: OPUS_CODEC,
            }),
        );
    } else {
        log("outgoing_no_media_info", { keys: Object.keys(r) });
    }
    const until = Date.now() + 15_000;
    while (Date.now() < until && !events.some((e) => e.act === "answer" && String(e.callId) === String(r.callId))) {
        await sleep(500);
    }
    await guarded("cancelCall", () => api.cancelCall(peerId, r.callId));
}

main().catch((e) => stop("unexpected: " + String(e?.message ?? e).slice(0, 120)));
