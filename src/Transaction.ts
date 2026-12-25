import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PrivateKey } from './helpers/PrivateKey.js'
import {
  Operation,
  OperationName,
  OperationBody,
  TransactionType,
  TransactionStatus,
  BroadcastResult,
  UpdateProposalOperation
} from './types.js'
import { ByteBuffer } from './helpers/ByteBuffer.js'
import { Serializer } from './helpers/serializer.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { config } from './config.js'
import { callRPC, isNodeFault, jsonRPCCall, RPCError, withFailover } from './helpers/call.js'
import { DigestData } from './types.js'
import { sleep } from './helpers/sleep.js'
import { cachedRPC } from './helpers/cachedRPC.js'

/** Chain times are UTC without the "Z" */
const chainTime = (time: string) => new Date(time + 'Z').getTime()

/** Date objects and strings with a zone ("Z", "+03:30") as chain time; other values unchanged */
const toChainTime = (time: unknown) =>
  time instanceof Date || (typeof time === 'string' && /(Z|[+-]\d\d:?\d\d)$/i.test(time))
    ? new Date(time).toISOString().slice(0, -5)
    : time

// shortcut: date fields hard-coded as of HF28; update if a hardfork adds one to an operation
const DATE_FIELDS: Partial<Record<OperationName, string[]>> = {
  limit_order_create: ['expiration'],
  limit_order_create2: ['expiration'],
  escrow_transfer: ['ratification_deadline', 'escrow_expiration'],
  create_proposal: ['start_date', 'end_date']
}

/** Copy of `body` with the dates and id order nodes want: they parse the JSON, not the signed bytes */
const toChainFormat = <O extends OperationName>(name: O, body: OperationBody<O>) => {
  const copy: Record<string, unknown> = { ...body }
  for (const key of DATE_FIELDS[name] ?? []) copy[key] = toChainTime(copy[key])
  if (copy.proposal_ids) {
    // Nodes reject these unless they are unique and sorted
    copy.proposal_ids = [...new Set(copy.proposal_ids as number[])].sort((a, b) => a - b)
  }
  if (name === 'update_proposal') {
    const extensions = copy.extensions as UpdateProposalOperation['extensions'] | undefined
    copy.extensions = extensions?.map(([id, ext]) => [
      id,
      { ...ext, end_date: toChainTime(ext.end_date) }
    ])
  }
  return copy as OperationBody<O>
}

const findTransaction = (transaction_id: string, expiration: string) =>
  callRPC<TransactionStatus>('transaction_status_api.find_transaction', {
    transaction_id,
    expiration
  })

/** An expiry becomes final only once a block past the expiration is irreversible */
const EXPIRY_GRACE = 30_000

interface TransactionOptions {
  transaction?: TransactionType | Transaction
  /**
   * Transaction expiration in milliseconds (ms) - max 86400000 (24 hours)
   * @default 60_000
   */
  expiration?: number
}

export class Transaction {
  transaction?: TransactionType

  expiration: number = 60_000

  /** Id of the last broadcast a node may have accepted; for that id a duplicate error is success */
  private sentTxId?: string

  constructor(options?: TransactionOptions) {
    if (options?.transaction) {
      if (options.transaction instanceof Transaction) {
        this.transaction = options.transaction.transaction
        this.expiration = options.transaction.expiration
      } else {
        this.transaction = options.transaction
      }
      this.digest() // rejects a transaction that cannot be serialized
    }
    if (options?.expiration) {
      this.expiration = options.expiration
    }
  }

  /**
   * Adds an operation to the transaction. If no transaction exists, creates one first.
   * @template O Operation name type for type safety
   * @param operationName The name/type of the operation to add (e.g., 'transfer', 'vote', 'comment')
   * @param operationBody The operation data/body for the specified operation type
   * @returns Promise that resolves when the operation is added
   * @throws Error if the transaction is already signed, or global properties cannot be retrieved
   */
  async addOperation<O extends OperationName>(
    operationName: O,
    operationBody: OperationBody<O>
  ): Promise<void> {
    if (!this.transaction) {
      await this.createTransaction(this.expiration)
    }
    if (this.transaction!.signatures.length) {
      throw new Error('Cannot add an operation to a signed transaction; create a new Transaction')
    }
    this.transaction!.operations.push([
      operationName,
      toChainFormat(operationName, operationBody)
    ] as Operation)
  }

  /**
   * Signs the transaction with the provided key(s), supporting both single and multi-signature transactions.
   * For multi-signature, you can sign with all keys at once or sign individually by calling this method multiple times.
   * @param keys Single PrivateKey or array of PrivateKeys to sign the transaction with
   * @returns The signed transaction
   * @throws Error if no transaction exists to sign, or its text has characters nodes cannot read
   */
  sign(keys: PrivateKey | PrivateKey[]): TransactionType {
    if (!this.transaction) {
      throw new Error('First create a transaction by .addOperation()')
    }
    // Nodes misread the \b, \f, and \u escapes, so they would check the signature against other text
    const json = JSON.stringify(this.transaction).replaceAll('\\\\', '') // escaped backslashes are fine
    if (/\\[bfu]/.test(json)) {
      throw new Error('Hive nodes cannot read control characters or half of an emoji; remove them')
    }
    const { digest } = this.digest()
    // Sign with every key before adding any signature, so a bad key changes nothing
    const signatures = (Array.isArray(keys) ? keys : [keys]).map((key) =>
      key.sign(digest).customToString()
    )
    this.transaction.signatures.push(...signatures)
    return this.transaction
  }

  /**
   * Broadcasts the signed transaction to the Hive network.
   * Automatically handles retries and duplicate transaction detection.
   * `RPCError` means the chain rejected the transaction, except "Duplicate transaction check failed":
   * then a transaction with this exact id was accepted before. If you are resending a saved
   * transaction, it went through; call `checkStatus()` and do not pay again.
   * Any other error from sending means the outcome is unknown: call `checkStatus()` or broadcast this
   * same object again, and do not build a new transaction before this one has expired.
   * @param checkStatus By default (false) the transaction is not guaranteed to be included in a block.
   * For example the transaction can expire while waiting in mempool.
   * If you pass true here, the function will wait for the transaction to be either included or dropped
   * before returning a result.
   * @returns Promise resolving to broadcast result
   * @throws RPCError if the chain rejected the transaction, or already has it (see above)
   * @throws Error if there is no signed transaction, or the outcome is unknown (see `cause`)
   */
  async broadcast(checkStatus = false): Promise<BroadcastResult> {
    if (!this.transaction) {
      throw new Error(
        'Attempted to broadcast an empty transaction. Add operations by .addOperation()'
      )
    }
    if (this.transaction.signatures.length === 0) {
      throw new Error(
        'Attempted to broadcast a transaction with no signatures. Sign using .sign(keys)'
      )
    }
    const tx_id = this.digest().txId
    const { expiration } = this.transaction
    const send = jsonRPCCall('condenser_api.broadcast_transaction', [this.transaction])
    let attempts = 0
    try {
      await withFailover(
        'nodes',
        (node) => {
          attempts++
          return send(node)
        },
        config.retry
      )
    } catch (cause) {
      const answered = cause instanceof RPCError && !isNodeFault(cause)
      // An earlier attempt may have delivered it, then this answer does not tell the outcome
      const resent = attempts > 1 || this.sentTxId === tx_id
      if (!attempts || (answered && !resent)) {
        throw cause
      }
      this.sentTxId = tx_id
      if (!answered || !cause.message.includes('Duplicate transaction check failed')) {
        throw new Error(
          `Outcome of transaction ${tx_id} is unknown: it may be on the chain. Use .checkStatus() or .broadcast() again before building a new one. Last answer: ${(cause as Error).message}`,
          { cause }
        )
      }
    }
    this.sentTxId = tx_id
    if (!checkStatus) {
      return { tx_id, status: 'unknown' }
    }
    // The node has accepted it, so an error from here on must not look like a failed broadcast
    try {
      // Time left until expiration on the chain's clock; the local clock may be off
      const { time } = await cachedRPC('condenser_api.get_dynamic_global_properties')
      const deadline = Date.now() + chainTime(expiration) - chainTime(time) + EXPIRY_GRACE
      for (let i = 0; Date.now() < deadline; i++) {
        await sleep(1000 + i * 300)
        const { status } = await findTransaction(tx_id, expiration)
        if (
          status === 'within_irreversible_block' ||
          status === 'expired_irreversible' ||
          status === 'too_old'
        ) {
          return { tx_id, status }
        }
      }
    } catch {
      // fall through to 'unknown'
    }
    return { tx_id, status: 'unknown' }
  }

  /**
   * Returns the transaction digest containing the transaction ID and hash.
   * The digest can be used to verify signatures and for transaction identification.
   * @returns DigestData containing transaction ID and hash
   * @throws Error if no transaction exists
   */
  digest(): DigestData {
    if (!this.transaction) {
      throw new Error('First create a transaction by .addOperation()')
    }
    const buffer = new ByteBuffer(ByteBuffer.DEFAULT_CAPACITY, ByteBuffer.LITTLE_ENDIAN)
    const temp = { ...this.transaction }
    try {
      Serializer.Transaction(buffer, temp)
    } catch (cause) {
      throw new Error('Unable to serialize transaction: ' + cause)
    }
    buffer.flip()
    const transactionData = new Uint8Array(buffer.toBuffer())
    const txId = bytesToHex(sha256(transactionData)).slice(0, 40)
    const digest = sha256(new Uint8Array([...hexToBytes(config.chain_id), ...transactionData]))
    return { digest, txId }
  }

  /**
   * Adds a signature to an already created transaction. Useful when signing with external tools.
   * Multiple signatures can be added one at a time for multi-signature transactions.
   * @param signature The signature string in hex format (must be exactly 130 characters)
   * @returns The transaction with the added signature
   * @throws Error if no transaction exists or signature format is invalid
   */
  addSignature(signature: string): TransactionType {
    if (!this.transaction) {
      throw new Error('First create a transaction by .create(operations)')
    }
    if (typeof signature !== 'string') {
      throw new Error('Signature must be string')
    }
    if (signature.length !== 130) {
      throw new Error('Signature must be 130 characters long')
    }
    this.transaction.signatures.push(signature)
    return this.transaction
  }

  /** Get the status of the current transaction. */
  async checkStatus(): Promise<TransactionStatus> {
    return findTransaction(this.digest().txId, this.transaction!.expiration)
  }

  /**
   * Creates the transaction structure and initializes it with blockchain data.
   * Retrieves current head block information and sets up reference block data.
   * @private
   * @param expiration Transaction expiration in milliseconds
   */
  private createTransaction = async (expiration: number) => {
    const props = await cachedRPC('condenser_api.get_dynamic_global_properties')
    const bytes = hexToBytes(props.head_block_id)
    const refBlockPrefix = Number(new Uint32Array(bytes.buffer, bytes.byteOffset + 4, 1)[0])
    // From chain time, so a wrong local clock cannot make the transaction expired on arrival
    const expirationIso = new Date(chainTime(props.time) + expiration).toISOString().slice(0, -5)
    // A concurrent addOperation may have created it while we waited
    this.transaction ??= {
      expiration: expirationIso,
      extensions: [],
      operations: [],
      ref_block_num: props.head_block_number & 0xffff,
      ref_block_prefix: refBlockPrefix,
      signatures: []
    }
  }
}
