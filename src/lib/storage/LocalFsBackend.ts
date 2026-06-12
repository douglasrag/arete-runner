/**
 * LocalFsBackend — StorageBackend over the local filesystem, rooted at the
 * process working directory. This is the original behavior of the pipeline
 * stores, lifted out unchanged: the Actions runner and local dev use it because
 * they have the repo checked out on disk.
 */

import fs from "fs";
import path from "path";
import { StorageBackend } from "./StorageBackend";

export class LocalFsBackend implements StorageBackend {
  constructor(private root: string = process.cwd()) {}

  private abs(p: string): string {
    return path.join(this.root, p);
  }

  async read(p: string): Promise<string | null> {
    try {
      return fs.readFileSync(this.abs(p), "utf8");
    } catch {
      return null;
    }
  }

  async write(p: string, content: string): Promise<void> {
    const full = this.abs(p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }

  async list(dir: string): Promise<string[]> {
    try {
      return fs.readdirSync(this.abs(dir));
    } catch {
      return [];
    }
  }

  async delete(p: string): Promise<boolean> {
    try {
      fs.unlinkSync(this.abs(p));
      return true;
    } catch {
      return false;
    }
  }
}

/** Shared default backend for callers that haven't been given an explicit one
 *  (the runner, local dev, and the hosted app until a session backend is wired).
 *
 *  Rooted at ARETE_DATA_DIR when set — the public runner checks out the user's
 *  backend repo into a sibling dir and points here, so both stores (which default
 *  to this backend) read/write the user's data without any signature threading. */
export const localBackend = new LocalFsBackend(process.env.ARETE_DATA_DIR || process.cwd());
