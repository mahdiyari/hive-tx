import { ripemd160 } from '@noble/hashes/legacy.js'
import { decode as decodeBase58, encode as encodeBase58 } from './base58.js'
import { config } from '../config.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { Signature } from './Signature.js'

export class PublicKey {
  key: Uint8Array
  prefix: string

  /**
   * Creates a new PublicKey instance from raw bytes.
   * @param key Raw public key bytes (33 bytes, compressed format)
   * @param prefix Optional address prefix (defaults to config.address_prefix)
   */
  constructor(key: Uint8Array, prefix?: string) {
    this.key = key
    this.prefix = prefix ?? config.address_prefix
    // assert(secp256k1.publicKeyVerify(key), 'invalid public key')
  }

  /**
   * Creates a PublicKey from a string representation.
   * @param wif Public key string (e.g., "STM8m5UgaFAAYQRuaNejYdS8FVLVp9Ss3K1qAVk5de6F8s3HnVbvA")
   * @returns New PublicKey instance
   * @throws Error if the key format is invalid or the checksum does not match
   */
  static fromString(wif: string): PublicKey {
    const { key, prefix } = decodePublic(wif)
    return new PublicKey(key, prefix)
  }

  /**
   * Creates a PublicKey from a string or returns the instance if already a PublicKey.
   * @param value Public key string or PublicKey instance
   * @returns New or existing PublicKey instance
   */
  static from(value: string | PublicKey): PublicKey {
    if (value instanceof PublicKey) {
      return value
    } else {
      return PublicKey.fromString(value as string)
    }
  }

  /**
   * Verifies a signature against a message hash.
   * @param message 32-byte message hash to verify
   * @param signature Signature to verify
   * @returns True if signature is valid, false otherwise
   * @throws Error if message is not 32 bytes
   */
  verify(message: Uint8Array, signature: Signature | string): boolean {
    // noble would check only the first 32 bytes of anything longer
    if (message.length !== 32) {
      throw new Error('Expected a valid sha256 hash as message')
    }
    try {
      const { data } = typeof signature === 'string' ? Signature.from(signature) : signature
      return secp256k1.verify(data, message, this.key, { prehash: false, format: 'compact' })
    } catch {
      return false // a malformed signature or key
    }
  }

  /**
   * Returns the public key as a string for storage or transmission.
   * @returns Public key string with prefix (e.g., "STM8m5UgaFAAYQRuaNejYdS8FVLVp9Ss3K1qAVk5de6F8s3HnVbvA")
   */
  toString(): string {
    return encodePublic(this.key, this.prefix)
  }

  /**
   * Returns JSON representation (same as toString()).
   * @returns Public key string
   */
  toJSON(): string {
    return this.toString()
  }

  /**
   * Returns a string representation for debugging.
   * @returns Formatted public key string
   */
  inspect(): string {
    return `PublicKey: ${this.toString()}`
  }
}

const encodePublic = (key: Uint8Array, prefix: string): string => {
  const checksum = ripemd160(key)
  return prefix + encodeBase58(new Uint8Array([...key, ...checksum.subarray(0, 4)]))
}

/** Decode bs58+ripemd160-checksum encoded public key. */
const decodePublic = (encodedKey: string) => {
  // Keys have 53 characters; decoding time grows with the square of the length
  if (encodedKey.length > 60) {
    throw new Error('Public key is too long')
  }
  const prefix = encodedKey.slice(0, 3)
  encodedKey = encodedKey.slice(3)
  const buffer = decodeBase58(encodedKey)
  const key = buffer.subarray(0, -4)
  const checksum = ripemd160(key).subarray(0, 4)
  if (checksum.some((byte, i) => byte !== buffer[key.length + i])) {
    throw new Error('Public key checksum mismatch')
  }
  if (key.length !== 33) {
    throw new Error('Public key must be 33 bytes')
  }
  return { key: key as Uint8Array, prefix }
}
