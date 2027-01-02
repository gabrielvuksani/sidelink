// ─── Encryption Utilities ────────────────────────────────────────────
// AES-256-GCM encryption for at-rest secrets (private keys, session tokens).
// There is one way to the key, and it checks it: see keychain.ts.

export { createKeychainEncryptionProvider, initKeychain } from './keychain';
