import * as fs from "node:fs";
import * as path from "node:path";

const MAX_SECRET_BYTES = 4096;

export function readSecretFile(filePath, label) {
  const resolved = path.resolve(filePath);
  let fd;
  try {
    fd = fs.openSync(
      resolved,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error && error.code === "ELOOP") {
      throw new Error(`${label} must be a regular file, not a symlink`, { cause: error });
    }
    throw error;
  }
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${label} must be a regular file, not a symlink`);
    if (stats.size <= 0 || stats.size > MAX_SECRET_BYTES) {
      throw new Error(`${label} has an invalid size`);
    }
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(`${label} has insecure permissions (${mode.toString(8)}); use 400 or 600`);
    }
    const buffer = Buffer.alloc(MAX_SECRET_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stats.size) throw new Error(`${label} has an invalid size`);
    const value = buffer.toString("utf8", 0, length).trim();
    if (!value) throw new Error(`${label} is empty`);
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

export function loadSecret(env, fileVar, directVar, label) {
  const file = env[fileVar]?.trim();
  return file ? readSecretFile(file, label) : env[directVar]?.trim() || undefined;
}
