import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import type { TLSSocket } from "node:tls";
import type {
  PrecommitMessage,
  PrevoteMessage,
  ProposalMessage,
  RoundChangeMessage,
} from "./consensus-types.ts";
import type { Block } from "./types.ts";

export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface PeerChainStatus {
  validator_id: string;
  height: number;
  latest_hash: string;
  round: number;
}

export interface PeerEndpoint {
  validator_id: string;
  base_url: string;
}

export interface MtlsConfig {
  caCert: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
  requestCert: true;
  rejectUnauthorized: true;
  peerCertFingerprints?: Record<string, string>;
}

export interface PeerMessageHandler {
  handleProposal(msg: ProposalMessage): Promise<void>;
  handlePrevote(msg: PrevoteMessage): Promise<void>;
  handlePrecommit(msg: PrecommitMessage): Promise<void>;
  handleRoundChange(msg: RoundChangeMessage): Promise<void>;
  getChainStatus(): PeerChainStatus;
  getBlocksFrom(fromIndex: number): Block[];
}

export interface PeerTransport {
  broadcastProposal(msg: ProposalMessage): Promise<void>;
  broadcastPrevote(msg: PrevoteMessage): Promise<void>;
  broadcastPrecommit(msg: PrecommitMessage): Promise<void>;
  broadcastRoundChange(msg: RoundChangeMessage): Promise<void>;
  getPeerIds(): string[];
  fetchPeerStatus(peerId: string): Promise<PeerChainStatus | null>;
  fetchPeerBlocks(peerId: string, fromIndex: number): Promise<Block[]>;
}

function readRequestBody(
  req: IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error("Request body timed out."));
      }
    }, timeoutMs);

    req.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        clearTimeout(timer);
        req.destroy();
        reject(new Error(`Request body exceeds limit of ${maxBytes} bytes.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

export class HttpPeerTransport implements PeerTransport {
  private readonly selfId: string;
  private readonly peers: Map<string, PeerEndpoint>;
  private readonly mtls?: MtlsConfig;
  private server: HttpServer | HttpsServer | null;

  constructor(selfId: string, peers: PeerEndpoint[], mtls?: MtlsConfig) {
    if (mtls) {
      if (!mtls.requestCert || !mtls.rejectUnauthorized) {
        throw new Error("mTLS requires requestCert: true and rejectUnauthorized: true.");
      }
      for (const peer of peers) {
        const parsed = new URL(peer.base_url);
        if (parsed.protocol !== "https:") {
          throw new Error(`Peer "${peer.validator_id}" must use https:// when mTLS is enabled.`);
        }
      }
    }
    this.selfId = selfId;
    this.peers = new Map(
      peers
        .filter((peer) => peer.validator_id !== selfId)
        .map((peer) => [peer.validator_id, peer]),
    );
    this.mtls = mtls;
    this.server = null;
  }

  private verifyIncomingPeerCertificate(req: IncomingMessage): void {
    if (!this.mtls) {
      return;
    }
    const tlsSocket = req.socket as TLSSocket;
    if (!tlsSocket.authorized) {
      throw new Error("Unauthorized mTLS peer client certificate.");
    }
    const peerCert = tlsSocket.getPeerCertificate();
    const claimedIdHeader = req.headers["x-validator-id"];
    const claimedId = Array.isArray(claimedIdHeader) ? claimedIdHeader[0] : claimedIdHeader;
    if (!claimedId || !peerCert || !peerCert.subject) {
      throw new Error("Missing mTLS client certificate or X-Validator-Id header.");
    }
    const expectedFingerprint = this.mtls.peerCertFingerprints?.[claimedId];
    if (expectedFingerprint) {
      if (peerCert.fingerprint256 !== expectedFingerprint) {
        throw new Error(`mTLS certificate fingerprint mismatch for "${claimedId}".`);
      }
      return;
    }
    if (peerCert.subject.CN !== claimedId) {
      throw new Error(`mTLS certificate CN "${peerCert.subject.CN}" does not match X-Validator-Id "${claimedId}".`);
    }
  }

  getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  async startServer(port: number, host: string, handler: PeerMessageHandler): Promise<void> {
    const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      try {
        this.verifyIncomingPeerCertificate(req);
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
        if (req.method === "GET" && url.pathname === "/chain/status") {
          sendJson(res, 200, handler.getChainStatus());
          return;
        }
        if (req.method === "GET" && url.pathname === "/chain/blocks") {
          const fromParam = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
          const fromIndex = Number.isFinite(fromParam) && fromParam >= 0 ? fromParam : 0;
          sendJson(res, 200, { blocks: handler.getBlocksFrom(fromIndex) });
          return;
        }
        if (req.method === "POST") {
          const raw = await readRequestBody(req);
          const parsed = JSON.parse(raw) as unknown;
          if (url.pathname === "/consensus/proposal") {
            await handler.handleProposal(parsed as ProposalMessage);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (url.pathname === "/consensus/prevote") {
            await handler.handlePrevote(parsed as PrevoteMessage);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (url.pathname === "/consensus/precommit") {
            await handler.handlePrecommit(parsed as PrecommitMessage);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (url.pathname === "/consensus/round-change") {
            await handler.handleRoundChange(parsed as RoundChangeMessage);
            sendJson(res, 200, { ok: true });
            return;
          }
        }
        sendJson(res, 404, { error: "Not found" });
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : "Bad request" });
      }
    };

    this.server = this.mtls
      ? createHttpsServer(
          {
            ca: this.mtls.caCert,
            cert: this.mtls.cert,
            key: this.mtls.key,
            requestCert: this.mtls.requestCert,
            rejectUnauthorized: this.mtls.rejectUnauthorized,
          },
          listener,
        )
      : createHttpServer(listener);

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(port, host, () => resolve());
    });
  }

  async stopServer(): Promise<void> {
    if (!this.server) {
      return;
    }
    const active = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      active.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private requestJson<T>(urlString: string, method: "GET" | "POST", body?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const target = new URL(urlString);
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const isHttps = target.protocol === "https:";
      if (this.mtls && !isHttps) {
        reject(new Error("Refusing non-HTTPS peer request while mTLS is enabled."));
        return;
      }
      const headers: Record<string, string | number> = {
        "X-Validator-Id": this.selfId,
      };
      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = Buffer.byteLength(payload, "utf8");
      }

      const handleResponse = (res: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`Peer returned HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch (err) {
            reject(err);
          }
        });
      };

      const req = isHttps
        ? httpsRequest(
            target,
            {
              method,
              headers,
              timeout: DEFAULT_REQUEST_TIMEOUT_MS,
              ca: this.mtls?.caCert,
              cert: this.mtls?.cert,
              key: this.mtls?.key,
              rejectUnauthorized: true,
            },
            handleResponse,
          )
        : httpRequest(
            target,
            { method, headers, timeout: DEFAULT_REQUEST_TIMEOUT_MS },
            handleResponse,
          );

      req.on("timeout", () => {
        req.destroy(new Error("Peer request timed out."));
      });

      req.on("error", reject);
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  private async broadcastToAll(path: string, message: unknown): Promise<void> {
    const deliveries = Array.from(this.peers.values()).map(async (peer) => {
      try {
        await this.requestJson(`${peer.base_url}${path}`, "POST", message);
      } catch {
        return;
      }
    });
    await Promise.all(deliveries);
  }

  async broadcastProposal(msg: ProposalMessage): Promise<void> {
    await this.broadcastToAll("/consensus/proposal", msg);
  }

  async broadcastPrevote(msg: PrevoteMessage): Promise<void> {
    await this.broadcastToAll("/consensus/prevote", msg);
  }

  async broadcastPrecommit(msg: PrecommitMessage): Promise<void> {
    await this.broadcastToAll("/consensus/precommit", msg);
  }

  async broadcastRoundChange(msg: RoundChangeMessage): Promise<void> {
    await this.broadcastToAll("/consensus/round-change", msg);
  }

  async fetchPeerStatus(peerId: string): Promise<PeerChainStatus | null> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return null;
    }
    try {
      return await this.requestJson<PeerChainStatus>(`${peer.base_url}/chain/status`, "GET");
    } catch {
      return null;
    }
  }

  async fetchPeerBlocks(peerId: string, fromIndex: number): Promise<Block[]> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return [];
    }
    try {
      const response = await this.requestJson<{ blocks: Block[] }>(
        `${peer.base_url}/chain/blocks?from=${fromIndex}`,
        "GET",
      );
      return response.blocks;
    } catch {
      return [];
    }
  }
}

export class InProcessPeerNetwork {
  private readonly handlers: Map<string, PeerMessageHandler>;
  private readonly onlineFlags: Map<string, boolean>;

  constructor() {
    this.handlers = new Map();
    this.onlineFlags = new Map();
  }

  registerNode(validatorId: string, handler: PeerMessageHandler): void {
    this.handlers.set(validatorId, handler);
    this.onlineFlags.set(validatorId, true);
  }

  setNodeOnline(validatorId: string, online: boolean): void {
    this.onlineFlags.set(validatorId, online);
  }

  isNodeOnline(validatorId: string): boolean {
    return this.onlineFlags.get(validatorId) ?? false;
  }

  createTransport(selfId: string): PeerTransport {
    return new InProcessPeerTransport(selfId, this);
  }

  getPeerIds(excludeId: string): string[] {
    return Array.from(this.handlers.keys()).filter((id) => id !== excludeId);
  }

  async deliver(
    senderId: string,
    fn: (handler: PeerMessageHandler) => Promise<void>,
  ): Promise<void> {
    if (!this.isNodeOnline(senderId)) {
      return;
    }
    for (const [peerId, handler] of this.handlers.entries()) {
      if (peerId === senderId || !this.isNodeOnline(peerId)) {
        continue;
      }
      try {
        await fn(handler);
      } catch {
        continue;
      }
    }
  }

  getStatus(requesterId: string, peerId: string): PeerChainStatus | null {
    if (!this.isNodeOnline(requesterId) || !this.isNodeOnline(peerId)) {
      return null;
    }
    const handler = this.handlers.get(peerId);
    return handler ? handler.getChainStatus() : null;
  }

  getBlocks(requesterId: string, peerId: string, fromIndex: number): Block[] {
    if (!this.isNodeOnline(requesterId) || !this.isNodeOnline(peerId)) {
      return [];
    }
    const handler = this.handlers.get(peerId);
    return handler ? handler.getBlocksFrom(fromIndex) : [];
  }
}

class InProcessPeerTransport implements PeerTransport {
  private readonly selfId: string;
  private readonly network: InProcessPeerNetwork;

  constructor(selfId: string, network: InProcessPeerNetwork) {
    this.selfId = selfId;
    this.network = network;
  }

  getPeerIds(): string[] {
    return this.network.getPeerIds(this.selfId);
  }

  async broadcastProposal(msg: ProposalMessage): Promise<void> {
    await this.network.deliver(this.selfId, (handler) => handler.handleProposal(msg));
  }

  async broadcastPrevote(msg: PrevoteMessage): Promise<void> {
    await this.network.deliver(this.selfId, (handler) => handler.handlePrevote(msg));
  }

  async broadcastPrecommit(msg: PrecommitMessage): Promise<void> {
    await this.network.deliver(this.selfId, (handler) => handler.handlePrecommit(msg));
  }

  async broadcastRoundChange(msg: RoundChangeMessage): Promise<void> {
    await this.network.deliver(this.selfId, (handler) => handler.handleRoundChange(msg));
  }

  async fetchPeerStatus(peerId: string): Promise<PeerChainStatus | null> {
    return this.network.getStatus(this.selfId, peerId);
  }

  async fetchPeerBlocks(peerId: string, fromIndex: number): Promise<Block[]> {
    return this.network.getBlocks(this.selfId, peerId, fromIndex);
  }
}
