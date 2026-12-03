export class SecretStore {
  constructor(safeStorage = null) { this.safeStorage = safeStorage; this.available = false; }
  init(safeStorage) { this.safeStorage = safeStorage; this.available = !!safeStorage?.isEncryptionAvailable(); return this.available; }
  encrypt(value) {
    if (!value) return '';
    if (!this.available || !this.safeStorage) throw new Error('系统加密不可用，未保存 API Key；请启用 Windows DPAPI');
    return this.safeStorage.encryptString(value).toString('base64');
  }
  decrypt(encrypted) {
    if (!encrypted) return '';
    if (!this.available || !this.safeStorage) throw new Error('系统加密不可用，无法读取 API Key');
    return this.safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  }
}
