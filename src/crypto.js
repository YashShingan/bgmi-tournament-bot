import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';

const PREFIX = 'enc:v1:';

function deriveKey(secretInput) {
  const seed = secretInput || process.env.ROOM_ENCRYPTION_KEY || config.formsSecret || config.token || 'bgmi-dev-fallback';
  return createHash('sha256').update(String(seed)).digest();
}

/**
 * Encrypt sensitive room credentials using AES-256-GCM before persisting.
 */
export function encryptSecret(plaintext, secretInput) {
  const value = String(plaintext ?? '');
  if (!value) return value;
  if (value.startsWith(PREFIX)) return value;

  const key = deriveKey(secretInput);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt AES-256-GCM room credentials; passes through legacy plaintext safely.
 */
export function decryptSecret(stored, secretInput) {
  const value = String(stored ?? '');
  if (!value || !value.startsWith(PREFIX)) return value;

  const parts = value.slice(PREFIX.length).split(':');
  if (parts.length !== 3) return '';

  try {
    const [ivB64, tagB64, dataB64] = parts;
    const key = deriveKey(secretInput);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}
