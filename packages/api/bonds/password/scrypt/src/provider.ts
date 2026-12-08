import { scryptAsync } from '@noble/hashes/scrypt.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { compare as compareBcrypt } from 'bcryptjs'

import type { PasswordProvider } from '@molecule/api-password'

const options = { N: 2 ** 15, r: 8, p: 3, dkLen: 32, maxmem: 40 * 1024 * 1024 }
const scryptHash = /^\$scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/
const bcryptHash = /^\$2[aby]\$(?:0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}$/

/**
 * Uses a fixed, memory-hard scrypt profile for new hashes and verifies the
 * bcrypt format already stored by the default Node provider.
 */
export const provider: PasswordProvider = {
  async hash(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const key = await scryptAsync(password, salt, options)
    return `$scrypt$32768$8$3$${bytesToHex(salt)}$${bytesToHex(key)}`
  },
  async compare(password, passwordHash) {
    const match = scryptHash.exec(passwordHash)
    if (match) {
      const key = await scryptAsync(password, hexToBytes(match[1]), options)
      const expected = hexToBytes(match[2])
      let difference = 0
      for (let i = 0; i < key.length; i++) difference |= key[i] ^ expected[i]
      return difference === 0
    }

    return bcryptHash.test(passwordHash) && (await compareBcrypt(password, passwordHash))
  },
}
