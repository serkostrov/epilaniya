import { randomUUID } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import {
  browserEventKinds,
  numericId,
  sanitizeEvent,
  serverEventKinds,
  type ErrorEvent,
} from "../lib/telemetry-contract";
import type { VerifiedErrorContext } from "./error-event-context";

export type OperationalEvent = {
  source: "browser" | "next" | "transport";
  event: ErrorEvent;
  context: VerifiedErrorContext | null;
  scopeResolution: "verified" | "unscoped" | "denied" | "unavailable";
};
export type WriterOptions = {
  maxBytes?: number;
  rotations?: number;
  maxQueue?: number;
  onUnavailable?: () => void;
};
type WriterQueue = { tail: Promise<unknown>; queued: number };
const queuesKey = Symbol.for("epilaniya.error-event-writer-queues.v1");
const processState = globalThis as unknown as Record<
  symbol,
  Map<string, WriterQueue> | undefined
>;
const queues = (processState[queuesKey] ??= new Map<string, WriterQueue>());
function canonicalDirectory(directory: string) {
  const absolute = path.resolve(directory);
  let existing = absolute;
  for (;;) {
    try {
      return path.join(
        realpathSync(existing),
        path.relative(existing, absolute),
      );
    } catch (cause) {
      if ((cause as { code?: string }).code !== "ENOENT") return absolute;
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      existing = parent;
    }
  }
}
function queueFor(directory: string) {
  const key = canonicalDirectory(directory);
  let queue = queues.get(key);
  if (!queue) {
    queue = { tail: Promise.resolve(), queued: 0 };
    queues.set(key, queue);
  }
  return queue;
}
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, "r");
  try {
    // Unsupported directory fsync is a storage failure, never an acknowledged append.
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** One Next process per directory. Bundle copies share its queue; each accepted append and directory mutation are fsynced. */
export class ErrorEventWriter {
  private queue: WriterQueue;
  private maxBytes: number;
  private rotations: number;
  private maxQueue: number;
  constructor(
    readonly directory: string,
    private options: WriterOptions = {},
  ) {
    this.queue = queueFor(directory);
    this.maxBytes = options.maxBytes ?? 512 * 1024;
    this.rotations = options.rotations ?? 3;
    this.maxQueue = options.maxQueue ?? 100;
  }
  write(input: OperationalEvent): Promise<boolean> {
    if (!path.isAbsolute(this.directory) || this.queue.queued >= this.maxQueue)
      return Promise.resolve(false);
    if (
      ![...browserEventKinds, ...serverEventKinds].includes(
        input.event.kind as never,
      )
    )
      return Promise.resolve(false);
    const context = input.context;
    if (
      context &&
      (!numericId(context.actorId) ||
        (context.networkId !== null && !numericId(context.networkId)) ||
        (context.branchId !== null &&
          (!numericId(context.branchId) || context.networkId === null)))
    )
      return Promise.resolve(false);
    const line =
      JSON.stringify({
        version: 1,
        id: randomUUID(),
        at: new Date().toISOString(),
        source: ["browser", "next", "transport"].includes(input.source)
          ? input.source
          : "transport",
        scopeResolution: [
          "verified",
          "unscoped",
          "denied",
          "unavailable",
        ].includes(input.scopeResolution)
          ? input.scopeResolution
          : "unavailable",
        context: context
          ? {
              actorId: context.actorId,
              networkId: context.networkId,
              branchId: context.branchId,
            }
          : null,
        event: sanitizeEvent(input.event),
      }) + "\n";
    if (Buffer.byteLength(line) > Math.min(1024, this.maxBytes))
      return Promise.resolve(false);
    this.queue.queued++;
    const append = async () => {
      try {
        await this.append(line);
        return true;
      } catch {
        try {
          this.options.onUnavailable?.();
        } catch {
          // A diagnostic callback cannot poison the process queue.
        }
        return false;
      } finally {
        this.queue.queued--;
      }
    };
    const result = this.queue.tail.then(append, append);
    this.queue.tail = result;
    return result;
  }
  async flush() {
    await this.queue.tail;
  }
  private async append(line: string) {
    const created = await fs.mkdir(this.directory, {
      recursive: true,
      mode: 0o700,
    });
    const directory = await fs.lstat(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error("LOG_DIRECTORY_INVALID");
    await fs.chmod(this.directory, 0o700);
    await syncDirectory(this.directory);
    if (created) {
      // Persist every newly created directory entry, including its first existing parent.
      const firstParent = path.dirname(path.resolve(created));
      let parent = path.dirname(path.resolve(this.directory));
      for (;;) {
        await syncDirectory(parent);
        if (parent === firstParent) break;
        const next = path.dirname(parent);
        if (next === parent) throw new Error("LOG_PARENT_INVALID");
        parent = next;
      }
    }
    const current = path.join(this.directory, "events.current.jsonl");
    let size = 0;
    try {
      const currentStat = await fs.lstat(current);
      if (!currentStat.isFile() || currentStat.isSymbolicLink())
        throw new Error("LOG_FILE_INVALID");
      size = currentStat.size;
      // A killed process may leave one partial final line; retain every complete line.
      if (size > 0) {
        const handle = await fs.open(current, "r+");
        try {
          const tail = Buffer.alloc(Math.min(size, 1024));
          await handle.read(tail, 0, tail.length, size - tail.length);
          if (tail[tail.length - 1] !== 10) {
            const end = tail.lastIndexOf(10);
            if (end < 0 && size > tail.length)
              throw new Error("LOG_TAIL_INVALID");
            size = size - tail.length + end + 1;
            await handle.truncate(size);
            await handle.sync();
          }
        } finally {
          await handle.close();
        }
      }
    } catch (cause) {
      if ((cause as { code?: string }).code !== "ENOENT") throw cause;
    }
    if (size + Buffer.byteLength(line) > this.maxBytes) {
      await fs.rename(
        current,
        path.join(this.directory, `events.${Date.now()}.${randomUUID()}.jsonl`),
      );
      await syncDirectory(this.directory);
    }
    await this.prune();
    await syncDirectory(this.directory);
    const handle = await fs.open(current, "a", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(this.directory);
  }
  private async prune() {
    const rotated = (await fs.readdir(this.directory)).filter((name) =>
      /^events\.\d+\.[0-9a-f-]{36}\.jsonl$/.test(name),
    );
    const entries = await Promise.all(
      rotated.map(async (name) => ({
        name,
        stat: await fs.lstat(path.join(this.directory, name)),
      })),
    );
    entries.sort(
      (a, b) => b.stat.mtimeMs - a.stat.mtimeMs || b.name.localeCompare(a.name),
    );
    let retained = 0;
    for (const entry of entries) {
      if (entry.stat.isSymbolicLink() || !entry.stat.isFile())
        throw new Error("LOG_ROTATION_INVALID");
      if (entry.stat.size > this.maxBytes || retained >= this.rotations)
        await fs.unlink(path.join(this.directory, entry.name));
      else {
        await fs.chmod(path.join(this.directory, entry.name), 0o600);
        retained++;
      }
    }
  }
}
let writer: ErrorEventWriter | undefined;
let lastNotice = 0;
export function errorEventsEnabled() {
  return Boolean(
    process.env.EPILANIYA_ERROR_LOG_DIR &&
    path.isAbsolute(process.env.EPILANIYA_ERROR_LOG_DIR),
  );
}
export async function writeErrorEvent(
  event: OperationalEvent,
): Promise<boolean> {
  const directory = process.env.EPILANIYA_ERROR_LOG_DIR;
  if (!directory || !path.isAbsolute(directory)) return false;
  if (!writer || writer.directory !== directory)
    writer = new ErrorEventWriter(directory, {
      onUnavailable: () => {
        if (Date.now() - lastNotice > 60_000) {
          lastNotice = Date.now();
          console.error("[error-events] storage-unavailable");
        }
      },
    });
  return writer.write(event);
}
