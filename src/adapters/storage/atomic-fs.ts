import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

const TRANSIENT_WIN_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithWindowsRetry(srcPath: string, destPath: string): Promise<void> {
  const backoffs = [15, 30, 60, 120];
  for (let attempt = 0; attempt <= backoffs.length; attempt += 1) {
    try {
      await rename(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const waitMs = backoffs[attempt];
      if (code && TRANSIENT_WIN_CODES.has(code) && waitMs !== undefined) {
        await delay(waitMs);
        continue;
      }
      throw err;
    }
  }
}

export async function writeFileAtomic(
  targetPath: string,
  content: string | Uint8Array
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });

  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tempPath = `${targetPath}.tmp-${suffix}`;
  let renamed = false;

  try {
    const handle = await open(tempPath, "w");
    try {
      if (typeof content === "string") {
        await handle.writeFile(content, "utf8");
      } else {
        await handle.writeFile(content);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    await renameWithWindowsRetry(tempPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

export async function readTextIfExists(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function readBytesIfExists(targetPath: string): Promise<Uint8Array | null> {
  try {
    const buf = await readFile(targetPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function removeIfExists(targetPath: string): Promise<boolean> {
  try {
    await rm(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}
