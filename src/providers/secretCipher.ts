// =============================================================
// Cipher opcional para segredos do providers.json.
//
// O processo principal do Electron registra um cipher baseado em
// safeStorage (quando a criptografia está disponível). Fora do
// Electron (testes, TUI em Node) nenhum cipher é registrado e os
// valores são mantidos como texto puro, como antes.
// =============================================================

export interface ProviderSecretCipher {
  encrypt(value: string): string;
  decrypt(value: string): string;
}

const ENCRYPTED_PREFIX = 'safe:';

let activeCipher: ProviderSecretCipher | null = null;

export function setProviderSecretCipher(cipher: ProviderSecretCipher | null): void {
  activeCipher = cipher;
}

export function encryptProviderSecret(value: string): string {
  if (!value || !activeCipher || value.startsWith(ENCRYPTED_PREFIX)) return value;
  try {
    return activeCipher.encrypt(value);
  } catch {
    return value;
  }
}

export function decryptProviderSecret(value: string): string {
  if (!value.startsWith(ENCRYPTED_PREFIX) || !activeCipher) return value;
  try {
    return activeCipher.decrypt(value);
  } catch {
    return value;
  }
}
