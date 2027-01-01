import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 64
const SCRYPT_COST = 16_384
const SCRYPT_BLOCK_SIZE = 8
const SCRYPT_PARALLELIZATION = 1

function deriveKey(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, {
      N: SCRYPT_COST,
      r: SCRYPT_BLOCK_SIZE,
      p: SCRYPT_PARALLELIZATION,
    }, (error, key) => {
      if (error) reject(error)
      else resolve(key as Buffer)
    })
  })
}

export function isPasswordHash(value: string) {
  return value.startsWith('scrypt$')
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = await deriveKey(password, salt)

  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`
}

export async function verifyPassword(password: string, storedPassword: string) {
  if (!isPasswordHash(storedPassword)) {
    const expected = Buffer.from(storedPassword)
    const received = Buffer.from(password)
    return expected.length === received.length && timingSafeEqual(expected, received)
  }

  const [, saltValue, keyValue, extra] = storedPassword.split('$')
  if (!saltValue || !keyValue || extra) return false

  try {
    const salt = Buffer.from(saltValue, 'base64url')
    const expected = Buffer.from(keyValue, 'base64url')
    if (salt.length !== 16 || expected.length !== KEY_LENGTH) return false

    const received = await deriveKey(password, salt)
    return timingSafeEqual(expected, received)
  } catch {
    return false
  }
}
