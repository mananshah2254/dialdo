import { WebSocket } from "ws";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";
import { MediaSession } from "./media-session.js";
import type { Orchestrator } from "./orchestrator.js";
import type { SpeechService } from "./speech.js";
import type { TaskStore } from "./store.js";

type RelayEnvelope = { type?: string; callId?: string; frame?: string };

export class VirtualMediaSocket {
  readyState: number = WebSocket.OPEN;
  constructor(private relay: WebSocket, private callId: string) {}
  send(data: string) {
    if (this.readyState === WebSocket.OPEN && this.relay.readyState === WebSocket.OPEN) {
      this.relay.send(JSON.stringify({ type: "call_frame", callId: this.callId, frame: data }));
    }
  }
  close(code = 1000, reason = "Task finished") {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    if (this.relay.readyState === WebSocket.OPEN) this.relay.send(JSON.stringify({ type: "call_end", callId: this.callId, code, reason }));
  }
  remoteClose() { this.readyState = WebSocket.CLOSED; }
}

export class DeviceRelay {
  private socket?: WebSocket;
  private stopped = true;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private sessions = new Map<string, { socket: VirtualMediaSocket; session: MediaSession }>();

  constructor(
    private config: AppConfig,
    private store: TaskStore,
    private orchestrator: Orchestrator,
    private speech: SpeechService
  ) {}

  get connected() { return this.socket?.readyState === WebSocket.OPEN; }

  start() {
    if (!this.config.controlPlane.url || !this.config.controlPlane.deviceId || !this.config.controlPlane.deviceToken || !this.stopped) return;
    this.stopped = false; this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.socket?.close(1000, "CallPilot stopping"); this.socket = undefined;
    for (const value of this.sessions.values()) value.socket.close();
    this.sessions.clear();
  }

  private connect() {
    if (this.stopped || !this.config.controlPlane.url || !this.config.controlPlane.deviceId || !this.config.controlPlane.deviceToken) return;
    const url = `${this.config.controlPlane.url.replace(/^http/i, "ws")}/v1/device-relay`;
    const credential = `${this.config.controlPlane.deviceId}.${this.config.controlPlane.deviceToken}`;
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${credential}` }, handshakeTimeout: 15_000 });
    this.socket = socket;
    socket.on("open", () => {
      this.reconnectAttempt = 0;
      logger.info({ controlPlane: this.config.controlPlane.url, deviceId: this.config.controlPlane.deviceId }, "managed device relay connected");
      this.heartbeat = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "heartbeat" })); }, 30_000);
    });
    socket.on("message", (raw) => { void this.onMessage(socket, raw.toString()); });
    socket.on("error", (error) => logger.warn({ err: error }, "managed device relay error"));
    socket.on("close", () => {
      if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = undefined;
      if (this.socket === socket) this.socket = undefined;
      for (const value of this.sessions.values()) value.socket.close(); this.sessions.clear();
      if (!this.stopped) {
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt++, 5)) + Math.floor(Math.random() * 500);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
      }
    });
  }

  private async onMessage(relay: WebSocket, raw: string) {
    let message: RelayEnvelope;
    try { message = JSON.parse(raw) as RelayEnvelope; } catch { return; }
    if (!message.callId) return;
    if (message.type === "call_open") {
      const socket = new VirtualMediaSocket(relay, message.callId);
      this.sessions.set(message.callId, { socket, session: new MediaSession(socket, this.store, this.orchestrator, this.speech) });
      return;
    }
    if (message.type === "call_close") {
      this.sessions.get(message.callId)?.socket.remoteClose(); this.sessions.delete(message.callId); return;
    }
    if (message.type !== "call_frame" || typeof message.frame !== "string") return;
    const active = this.sessions.get(message.callId); if (!active) return;
    try { await active.session.onMessage(JSON.parse(message.frame) as Record<string, unknown>); }
    catch (error) { logger.error({ err: error, callId: message.callId }, "managed media frame failed"); }
  }
}
