import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

export type VaultBackendKind = 'electron-safe-storage' | 'windows-dpapi' | 'session-only';

export interface SafeStorageBridge {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface VaultBlobStore {
  getBlob(secretRef: string): { backend: string; ciphertextB64: string } | null;
  putBlob(secretRef: string, backend: string, ciphertextB64: string): void;
  deleteBlob(secretRef: string): void;
  listRefs(): string[];
}

export class CredentialVault {
  private readonly sessionSecrets = new Map<string, string>();
  private readonly knownSecretValues = new Set<string>();
  private readonly backendKind: VaultBackendKind;

  constructor(
    private readonly blobStore: VaultBlobStore,
    private readonly safeStorage?: SafeStorageBridge,
    options?: { allowWindowsDpapi?: boolean; forceSessionOnly?: boolean }
  ) {
    if (options?.forceSessionOnly) {
      this.backendKind = 'session-only';
    } else if (safeStorage && safeStorage.isEncryptionAvailable()) {
      this.backendKind = 'electron-safe-storage';
    } else if (options?.allowWindowsDpapi !== false && process.platform === 'win32' && this.probeWindowsDpapi()) {
      this.backendKind = 'windows-dpapi';
    } else {
      this.backendKind = 'session-only';
    }
  }

  getBackendKind(): VaultBackendKind {
    return this.backendKind;
  }

  isPersistent(): boolean {
    return this.backendKind !== 'session-only';
  }

  storeSecret(value: string, existingRef?: string | null): string {
    const ref = existingRef && existingRef.startsWith('vault:') ? existingRef : `vault:${crypto.randomUUID()}`;
    if (value.length > 0) {
      this.knownSecretValues.add(value);
    }

    if (this.backendKind === 'electron-safe-storage' && this.safeStorage) {
      const encrypted = this.safeStorage.encryptString(value);
      this.blobStore.putBlob(ref, this.backendKind, encrypted.toString('base64'));
      this.sessionSecrets.set(ref, value);
      return ref;
    }

    if (this.backendKind === 'windows-dpapi') {
      const encryptedB64 = this.dpapiProtect(value);
      this.blobStore.putBlob(ref, this.backendKind, encryptedB64);
      this.sessionSecrets.set(ref, value);
      return ref;
    }

    // Session-only fallback: never persist plaintext to SQLite
    this.sessionSecrets.set(ref, value);
    return ref;
  }

  getSecret(secretRef: string | null | undefined): string | null {
    if (!secretRef) return null;
    const cached = this.sessionSecrets.get(secretRef);
    if (cached !== undefined) {
      return cached;
    }

    const blob = this.blobStore.getBlob(secretRef);
    if (!blob) return null;

    try {
      let plain: string | null = null;
      if (blob.backend === 'electron-safe-storage' && this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
        plain = this.safeStorage.decryptString(Buffer.from(blob.ciphertextB64, 'base64'));
      } else if (blob.backend === 'windows-dpapi' && process.platform === 'win32') {
        plain = this.dpapiUnprotect(blob.ciphertextB64);
      }
      if (plain !== null) {
        this.sessionSecrets.set(secretRef, plain);
        if (plain.length > 0) this.knownSecretValues.add(plain);
      }
      return plain;
    } catch {
      return null;
    }
  }

  deleteSecret(secretRef: string | null | undefined): void {
    if (!secretRef) return;
    this.sessionSecrets.delete(secretRef);
    this.blobStore.deleteBlob(secretRef);
  }

  redactText(input: string): string {
    let output = input;
    // Sort longest-first so shorter prefix secrets never split longer secrets and leak their suffix
    const sortedSecrets = [...this.knownSecretValues].sort((a, b) => b.length - a.length);
    for (const secret of sortedSecrets) {
      if (secret.length >= 6) {
        output = output.split(secret).join('[REDACTED_SECRET]');
      }
    }
    output = output.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[REDACTED_SECRET]');
    output = output.replace(/(sk-[A-Za-z0-9_\-]{12,})/g, '[REDACTED_SECRET]');
    output = output.replace(/(x-api-key["']?\s*[:=]\s*["']?)([^"'\s,}]+)/gi, '$1[REDACTED_SECRET]');
    return output;
  }

  private probeWindowsDpapi(): boolean {
    try {
      const testCipher = this.dpapiProtect('hexwright-probe');
      const testPlain = this.dpapiUnprotect(testCipher);
      return testPlain === 'hexwright-probe';
    } catch {
      return false;
    }
  }

  private dpapiProtect(plainText: string): string {
    const inputB64 = Buffer.from(plainText, 'utf8').toString('base64');
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [Convert]::FromBase64String($env:HW_DPAPI_IN); ' +
      '$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Write([Convert]::ToBase64String($p))';
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, HW_DPAPI_IN: inputB64 },
      encoding: 'utf8',
      windowsHide: true
    }).trim();
  }

  private dpapiUnprotect(cipherB64: string): string {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [Convert]::FromBase64String($env:HW_DPAPI_IN); ' +
      '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Write([Convert]::ToBase64String($u))';
    const plainB64 = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, HW_DPAPI_IN: cipherB64 },
      encoding: 'utf8',
      windowsHide: true
    }).trim();
    return Buffer.from(plainB64, 'base64').toString('utf8');
  }
}
