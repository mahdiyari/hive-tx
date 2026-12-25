import { ByteBuffer } from './ByteBuffer.js'
import { cbc as AESCBC } from '@noble/ciphers/aes.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { PrivateKey } from './PrivateKey.js'
import { PublicKey } from './PublicKey.js'

export const encrypt = (
  privateKey: PrivateKey,
  publicKey: PublicKey,
  message: Uint8Array,
  nonce: bigint = uniqueNonce()
) => crypt(privateKey, publicKey, nonce, message)

export const decrypt = (
  privateKey: PrivateKey,
  publicKey: PublicKey,
  nonce: bigint,
  message: Uint8Array,
  checksum: number
): Uint8Array => {
  const d = crypt(privateKey, publicKey, nonce, message, checksum)
  return d.message
}

/**
 * @arg message - Encrypted or plain text message (see checksum)
 * @arg checksum - shared secret checksum (undefined to encrypt, else decrypt)
 */
const crypt = (
  privateKey: PrivateKey,
  publicKey: PublicKey,
  nonce: bigint,
  message: Uint8Array,
  checksum?: number
): { nonce: bigint; message: Uint8Array; checksum: number } => {
  const nonceL = typeof nonce === 'bigint' ? nonce : BigInt(nonce)
  const S = privateKey.getSharedSecret(publicKey)
  let ebuf = new ByteBuffer(ByteBuffer.DEFAULT_CAPACITY, ByteBuffer.LITTLE_ENDIAN)
  ebuf.writeUint64(nonceL)
  ebuf.append(S)
  ebuf.flip()

  const encryptionKey = sha512(new Uint8Array(ebuf.toBuffer()))
  const iv = encryptionKey.subarray(32, 48)
  const tag = encryptionKey.subarray(0, 32)

  // check if first 64 bit of sha256 hash treated as uint64_t truncated to 32 bits.
  const check = sha256(encryptionKey).subarray(0, 4)
  const cbuf = new ByteBuffer(ByteBuffer.DEFAULT_CAPACITY, ByteBuffer.LITTLE_ENDIAN)
  cbuf.append(check)
  cbuf.flip()
  const check32 = cbuf.readUint32()
  if (checksum !== undefined) {
    if (check32 !== checksum) {
      throw new Error('Invalid key')
    }
    message = AESCBC(tag, iv).decrypt(message)
  } else {
    message = AESCBC(tag, iv).encrypt(message)
  }
  return { nonce: nonceL, message, checksum: check32 }
}

/** @return {string} unique 64 bit unsigned number string.  Being time based,
 * this is careful to never choose the same nonce twice.  This value could
 * clsbe recorded in the blockchain for a long time.
 */
let uniqueNonceEntropy: number | null = null

const uniqueNonce = (): bigint => {
  if (uniqueNonceEntropy === null) {
    const randomPrivateKey = secp256k1.utils.randomSecretKey()
    uniqueNonceEntropy = Math.round((randomPrivateKey[0] << 8) | randomPrivateKey[1])
  }
  let long = BigInt(Date.now())
  const entropy = ++uniqueNonceEntropy % 0xffff
  long = (long << BigInt(16)) | BigInt(entropy)
  return long
}

// const toLongObj = (o) => (o ? (Long.isLong(o) ? o : Long.fromString(o)) : o)
