/**
 * ledger.ts — credit ledger for hosted (--http) mode.
 *
 * Zero-dependency JSON file store. Structure:
 *   { tokens: { "<token>": { name, balance, created_at, last_used_at } },
 *     tx: [{ ts, token, kind: "credit"|"debit", usd, note }] }
 *
 * Concurrency: exclusive lock file (mutex) around read-modify-write, then
 * write a temp file and rename it onto the ledger (atomic on the same
 * filesystem). The lock covers this process and other processes. A dead
 * owner's lock is removed; a live owner's lock is waited on.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export interface TokenRecord {
  name: string;
  balance: number; // USD credits, 6-decimal precision
  created_at: string;
  last_used_at?: string;
}

export interface TxRecord {
  ts: string;
  token: string;
  kind: "credit" | "debit";
  usd: number;
  note: string;
}

interface LedgerFile {
  tokens: Record<string, TokenRecord>;
  tx: TxRecord[];
}

const DEFAULT_PATH = join(process.env.HOME || ".", ".vedetta-mcp", "ledger.json");
const LOCK_WAIT_MS = 5_000;

function micro(usd: number): number {
  if (!Number.isFinite(usd)) return Number.NaN;
  return Math.round(usd * 1e6);
}

function fromMicro(n: number): number {
  return n / 1e6;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class Ledger {
  private data: LedgerFile = { tokens: {}, tx: [] };
  private path: string;
  private lockDepth = 0;

  constructor(path = process.env.VEDETTA_LEDGER_PATH || DEFAULT_PATH) {
    this.path = path;
    this.withLock(() => {
      /* load() inside the lock creates the file when it is missing */
    });
  }

  private lockPath(): string {
    return `${this.path}.lock`;
  }

  /** Test seam. Unset in production. Holds the lock so races are deterministic. */
  private holdForTests(): void {
    const hold = Number(process.env.VEDETTA_LEDGER_TEST_HOLD_MS || "");
    if (!Number.isFinite(hold) || hold <= 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(hold, 500));
  }

  private stealIfStale(lockPath: string): void {
    let pid: number | undefined;
    let mtime = Date.now();
    try {
      const txt = readFileSync(lockPath, "utf8").trim();
      const n = Number(txt);
      if (Number.isInteger(n) && n > 0) pid = n;
      mtime = statSync(lockPath).mtimeMs;
    } catch {
      return;
    }
    const age = Date.now() - mtime;
    if (pid !== undefined) {
      if (pidAlive(pid)) return;
      if (age < 1_000) return;
    } else if (age < 30_000) {
      return;
    }
    try {
      unlinkSync(lockPath);
    } catch {
      /* another waiter won the unlink */
    }
  }

  private acquire(): number {
    const lockPath = this.lockPath();
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, String(process.pid));
        return fd;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw err;
        this.stealIfStale(lockPath);
        if (Date.now() > deadline) throw new Error("ledger lock timeout");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  }

  private withLock<T>(fn: () => T): T {
    if (this.lockDepth > 0) return fn();
    const fd = this.acquire();
    this.lockDepth++;
    try {
      this.load();
      this.holdForTests();
      return fn();
    } finally {
      this.lockDepth--;
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        unlinkSync(this.lockPath());
      } catch {
        /* already released */
      }
    }
  }

  private load(): void {
    if (existsSync(this.path)) {
      try {
        this.data = JSON.parse(readFileSync(this.path, "utf8"));
        if (!this.data.tokens) this.data.tokens = {};
        if (!Array.isArray(this.data.tx)) this.data.tx = [];
      } catch {
        this.data = { tokens: {}, tx: [] };
      }
    } else {
      this.data = { tokens: {}, tx: [] };
      this.flush();
    }
  }

  private flush(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }

  /** Generate a new token with an initial credit balance. Returns the token. */
  issue(name: string, creditsUsd: number): string {
    return this.withLock(() => {
      const token = `vd_${randomBytes(24).toString("hex")}`;
      const credits = fromMicro(micro(creditsUsd));
      this.data.tokens[token] = {
        name,
        balance: Number.isFinite(credits) && credits > 0 ? credits : 0,
        created_at: new Date().toISOString(),
      };
      this.pushTx(token, "credit", this.data.tokens[token].balance, "issue");
      this.flush();
      return token;
    });
  }

  addCredits(token: string, creditsUsd: number): boolean {
    return this.withLock(() => {
      const rec = this.data.tokens[token];
      if (!rec) return false;
      const add = micro(creditsUsd);
      if (!Number.isFinite(add) || add <= 0) return false;
      rec.balance = fromMicro(micro(rec.balance) + add);
      this.pushTx(token, "credit", fromMicro(add), "topup");
      this.flush();
      return true;
    });
  }

  /** Debit if sufficient balance. Returns remaining balance, or undefined if
   * the token is unknown or the balance is insufficient. */
  debit(token: string, usd: number): number | undefined {
    return this.withLock(() => {
      const rec = this.data.tokens[token];
      if (!rec) return undefined;
      const cost = micro(usd);
      const bal = micro(rec.balance);
      if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(bal) || bal < cost) return undefined;
      rec.balance = fromMicro(bal - cost);
      rec.last_used_at = new Date().toISOString();
      this.pushTx(token, "debit", fromMicro(cost), "call");
      this.flush();
      return rec.balance;
    });
  }

  /** Return a reservation when the call failed or the receipt was under the cap.
   * Logged as "refund", not "topup". */
  refund(token: string, usd: number): boolean {
    return this.withLock(() => {
      const rec = this.data.tokens[token];
      if (!rec) return false;
      const cost = micro(usd);
      if (!Number.isFinite(cost) || cost < 0) return false;
      if (cost === 0) return true;
      rec.balance = fromMicro(micro(rec.balance) + cost);
      this.pushTx(token, "credit", fromMicro(cost), "refund");
      this.flush();
      return true;
    });
  }

  /** Non-mutating balance check. Returns balance or undefined if unknown. */
  balance(token: string): number | undefined {
    return this.withLock(() => this.data.tokens[token]?.balance);
  }

  get(token: string): TokenRecord | undefined {
    return this.withLock(() => {
      const rec = this.data.tokens[token];
      return rec ? { ...rec } : undefined;
    });
  }

  list(): Array<{ token: string } & TokenRecord> {
    return this.withLock(() => Object.entries(this.data.tokens).map(([token, rec]) => ({ token, ...rec })));
  }

  /** Test helper: full transaction list, newest last. */
  transactions(): TxRecord[] {
    return this.withLock(() => this.data.tx.map(tx => ({ ...tx })));
  }

  private pushTx(token: string, kind: "credit" | "debit", usd: number, note: string): void {
    this.data.tx.push({
      ts: new Date().toISOString(),
      token,
      kind,
      usd,
      note,
    });
    if (this.data.tx.length > 5000) this.data.tx = this.data.tx.slice(-1000);
  }
}
