import * as fs from "node:fs";
import * as path from "node:path";
import { validateMnemonic } from "bip39";

const MAX_SECRET_BYTES = 4096;

export function readProtectedSecretFile(filePath: string, label: string): string {
  const resolved = path.resolve(filePath);
  let fd: number;
  try {
    // Refuse symlinks at open time and avoid blocking on a substituted FIFO.
    fd = fs.openSync(
      resolved,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`${label} must be a regular file, not a symlink`, { cause: error });
    }
    throw error;
  }
  try {
    // Validate and read the same open file, even if its path is replaced.
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${label} must be a regular file, not a symlink`);
    if (stats.size <= 0 || stats.size > MAX_SECRET_BYTES) {
      throw new Error(`${label} has an invalid size`);
    }
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(`${label} has insecure permissions (${mode.toString(8)}); use 400 or 600`);
    }
    // Bound the read too: another writer could grow the open file after fstat.
    const buffer = Buffer.alloc(MAX_SECRET_BYTES + 1);
    let length = 0;
    // Even a series of one-byte reads needs at most the buffer length in calls.
    for (let readsLeft = buffer.length; readsLeft > 0 && length < buffer.length; readsLeft--) {
      const bytesRead = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stats.size) {
      throw new Error(`${label} has an invalid size`);
    }
    const value = buffer.toString("utf8", 0, length).trim();
    if (!value) throw new Error(`${label} is empty`);
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

export function loadWalletMnemonic(
  env: Pick<NodeJS.ProcessEnv, "MNEMONIC_FILE" | "MNEMONIC"> = process.env,
): string {
  const file = env.MNEMONIC_FILE?.trim();
  const mnemonic = file
    ? readProtectedSecretFile(file, "Wallet mnemonic file")
    : env.MNEMONIC?.trim();
  if (!mnemonic)
    throw new Error("MNEMONIC_FILE is required (MNEMONIC is supported for development)");
  if (!validateMnemonic(mnemonic)) throw new Error("Wallet mnemonic is not valid BIP-39");
  return mnemonic;
}

export function loadOracleApiToken(
  env: Pick<NodeJS.ProcessEnv, "ORACLE_API_TOKEN_FILE" | "ORACLE_API_TOKEN"> = process.env,
): string | undefined {
  const file = env.ORACLE_API_TOKEN_FILE?.trim();
  return file
    ? readProtectedSecretFile(file, "Oracle API token file")
    : env.ORACLE_API_TOKEN?.trim() || undefined;
}
