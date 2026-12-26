import { CertificateBlockchain } from "./chain.ts";
import { ConsensusEngine, type ConsensusRecoverySummary } from "./consensus-engine.ts";
import type { ConsensusStateRepository, CrashInjector } from "./consensus-repository.ts";
import type {
  ConsensusStage,
  PrecommitMessage,
  PrevoteMessage,
  ProposalMessage,
  QuorumCertificate,
  RoundChangeMessage,
} from "./consensus-types.ts";
import { GovernanceRegistryState } from "./governance.ts";
import { NonceStore, type NonceTransactionEnvelope, type NonceValidationOptions } from "./nonce-store.ts";
import type { PeerChainStatus, PeerMessageHandler, PeerTransport } from "./peer-transport.ts";
import { verifyTransactionAuthority } from "./registry.ts";
import type { Block, CertificateHashInput, Transaction, VerificationResult } from "./types.ts";

export interface NodeConfig {
  validatorId: string;
  validatorPrivateKeyPem: string;
  validatorIds: readonly string[];
  blockchain: CertificateBlockchain;
  governance: GovernanceRegistryState;
  nonceStore: NonceStore;
  transport: PeerTransport;
  consensusRepository?: ConsensusStateRepository;
  crashInjector?: CrashInjector;
}

export class CertificateNode implements PeerMessageHandler {
  readonly validatorId: string;
  private readonly validatorPrivateKeyPem: string;
  private readonly blockchain: CertificateBlockchain;
  private readonly governance: GovernanceRegistryState;
  private readonly nonceStore: NonceStore;
  private readonly transport: PeerTransport;
  private readonly consensus: ConsensusEngine;
  private readonly mempool: Transaction[];
  private readonly quorumCertificates: Map<number, QuorumCertificate>;
  private recovered: boolean;

  constructor(config: NodeConfig) {
    this.validatorId = config.validatorId;
    this.validatorPrivateKeyPem = config.validatorPrivateKeyPem;
    this.blockchain = config.blockchain;
    this.governance = config.governance;
    this.nonceStore = config.nonceStore;
    this.transport = config.transport;
    this.mempool = [];
    this.quorumCertificates = new Map();
    this.recovered = !config.consensusRepository;

    const nextHeight = this.blockchain.getLatestBlock().index + 1;
    this.consensus = new ConsensusEngine(
      config.validatorId,
      config.validatorPrivateKeyPem,
      config.validatorIds,
      this.blockchain.getRegistry(),
      nextHeight,
      {
        onBroadcastProposal: (msg) => this.transport.broadcastProposal(msg),
        onBroadcastPrevote: (msg) => this.transport.broadcastPrevote(msg),
        onBroadcastPrecommit: (msg) => this.transport.broadcastPrecommit(msg),
        onBroadcastRoundChange: (msg) => this.transport.broadcastRoundChange(msg),
        onCommit: async (block, qc) => {
          await this.blockchain.appendBlock(block);
          this.quorumCertificates.set(block.index, qc);
          const committedTxIds = new Set(block.transactions.map((tx) => tx.tx_id));
          for (let i = this.mempool.length - 1; i >= 0; i -= 1) {
            if (committedTxIds.has(this.mempool[i].tx_id)) {
              this.mempool.splice(i, 1);
            }
          }
        },
        getExpectedPreviousHash: (height) => {
          const blocks = this.blockchain.getBlocks();
          const prev = blocks[height - 1];
          if (!prev) {
            throw new Error(`Missing previous block for height ${height}.`);
          }
          return prev.hash;
        },
      },
      this.governance,
      this.nonceStore,
      config.consensusRepository,
      config.crashInjector,
    );
  }

  private assertRecovered(): void {
    if (!this.recovered) {
      throw new Error(
        `Node "${this.validatorId}" must run recoverConsensusState() before participating in consensus.`,
      );
    }
  }

  async recoverConsensusState(): Promise<ConsensusRecoverySummary> {
    const summary = await this.consensus.recoverConsensusState();
    this.recovered = true;
    return summary;
  }

  async recordPeerAck(
    height: number,
    round: number,
    stage: ConsensusStage,
    peerId: string,
    ackedAt?: string,
  ): Promise<void> {
    await this.consensus.recordPeerAck(height, round, stage, peerId, ackedAt);
  }

  getConsensusEngine(): ConsensusEngine {
    return this.consensus;
  }

  getBlockchain(): CertificateBlockchain {
    return this.blockchain;
  }

  getQuorumCertificate(height: number): QuorumCertificate | undefined {
    return this.quorumCertificates.get(height);
  }

  getChainStatus(): PeerChainStatus {
    const latest = this.blockchain.getLatestBlock();
    return {
      validator_id: this.validatorId,
      height: latest.index,
      latest_hash: latest.hash,
      round: this.consensus.getRound(),
    };
  }

  getBlocksFrom(fromIndex: number): Block[] {
    return this.blockchain.getBlocks().filter((block) => block.index >= fromIndex);
  }

  submitTransaction(
    tx: Transaction,
    envelope: NonceTransactionEnvelope,
    nonceOptions?: NonceValidationOptions,
  ): void {
    if (
      tx.tx_id !== envelope.tx_id ||
      tx.issuer_id !== envelope.signer_id ||
      tx.nonce !== envelope.nonce
    ) {
      throw new Error("Transaction envelope does not match signed transaction body.");
    }
    const authority = verifyTransactionAuthority(
      this.blockchain.getRegistry(),
      tx,
      this.governance,
      this.blockchain.getLatestBlock().index + 1,
    );
    if (!authority.authorized) {
      throw new Error(authority.reason ?? "Transaction failed authority check.");
    }
    if (this.mempool.some((queued) => queued.tx_id === tx.tx_id)) {
      throw new Error(`Transaction "${tx.tx_id}" is already queued in mempool.`);
    }
    const nonceCheck = this.nonceStore.validate(envelope, nonceOptions);
    if (!nonceCheck.valid) {
      throw new Error(nonceCheck.reason ?? "Transaction failed nonce/replay validation.");
    }
    this.mempool.push(tx);
  }

  async proposeNextBlock(timestamp: string = new Date().toISOString()): Promise<ProposalMessage> {
    this.assertRecovered();
    const transactions = this.mempool.slice();
    const block = this.blockchain.createSignedBlock(
      transactions,
      this.validatorId,
      this.validatorPrivateKeyPem,
      timestamp,
    );
    return this.consensus.createAndBroadcastProposal(block, timestamp);
  }

  async triggerRoundTimeout(timestamp: string = new Date().toISOString()): Promise<RoundChangeMessage> {
    this.assertRecovered();
    return this.consensus.triggerRoundTimeout(timestamp);
  }

  async handleProposal(msg: ProposalMessage): Promise<void> {
    this.assertRecovered();
    await this.consensus.handleProposal(msg);
  }

  async handlePrevote(msg: PrevoteMessage): Promise<void> {
    this.assertRecovered();
    await this.consensus.handlePrevote(msg);
  }

  async handlePrecommit(msg: PrecommitMessage): Promise<void> {
    this.assertRecovered();
    await this.consensus.handlePrecommit(msg);
  }

  async handleRoundChange(msg: RoundChangeMessage): Promise<void> {
    this.assertRecovered();
    await this.consensus.handleRoundChange(msg);
  }

  async syncFromPeers(): Promise<number> {
    const localHeight = this.blockchain.getLatestBlock().index;
    let bestPeerId: string | null = null;
    let bestHeight = localHeight;

    for (const peerId of this.transport.getPeerIds()) {
      const status = await this.transport.fetchPeerStatus(peerId);
      if (status && status.height > bestHeight) {
        bestHeight = status.height;
        bestPeerId = peerId;
      }
    }

    if (!bestPeerId) {
      return 0;
    }

    const missedBlocks = await this.transport.fetchPeerBlocks(bestPeerId, localHeight + 1);
    let applied = 0;
    for (const block of missedBlocks) {
      if (block.index === this.blockchain.getLatestBlock().index + 1) {
        await this.blockchain.appendBlock(block);
        this.consensus.syncHeight(block.index + 1);
        applied += 1;
      }
    }
    return applied;
  }

  async verifyCertificate(payload: CertificateHashInput): Promise<VerificationResult> {
    return this.blockchain.verifyCertificate(payload);
  }
}
