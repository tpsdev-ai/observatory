/**
 * Phase 2 Seam: Browser-side Ed25519 Message Signing.
 *
 * Flair Relay `Message` sends require an Ed25519 signature over canonical body
 * fields (`from`, `to`, `threadId`, `seq`, `kind`, `body`, `orgScope`,
 * `deadline`, `inReplyTo`, `parentContentHash`, `id`, `createdAt`, `contentHash`).
 *
 * In v1, the console supports full read/thread inspection and `ACK / CONSUME`.
 * When browser-side key pairing lands in Phase 2, an IndexedDB-backed WebCrypto
 * non-extractable Ed25519 keypair implements this interface so private keys
 * never leave the user's browser.
 */

export interface SignableRelayEnvelope {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly threadId: string;
  readonly seq: number;
  readonly kind: string;
  readonly body: string;
  readonly createdAt: string;
  readonly inReplyTo?: string;
}

export interface SignedRelayPayload {
  readonly envelope: SignableRelayEnvelope;
  readonly contentHash: string;
  readonly signature: string;
}

export interface MessageSigner {
  readonly available: boolean;
  readonly reason?: string;
  getPublicKeyHex(): Promise<string | null>;
  signEnvelope(envelope: SignableRelayEnvelope): Promise<SignedRelayPayload>;
}

export const unavailableBrowserSigner: MessageSigner = Object.freeze({
  available: false,
  reason:
    "Browser-side WebCrypto Ed25519 key pairing is scheduled for Phase 2. Read, thread inspection, and ACK/Consume are active now.",
  async getPublicKeyHex() {
    return null;
  },
  async signEnvelope() {
    throw new Error("Browser-side Ed25519 signing is not enabled yet (Phase 2)");
  },
});
