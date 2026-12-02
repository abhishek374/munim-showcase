/**
 * Write-behind checkpointer — keeps the graph off the database's critical path.
 *
 * The engine bench (23-Aug, eval/ask-munim/runs/…engine-bench…, since removed
 * with the legacy engine — see git history) showed the graph costs nothing
 * extra UNTIL the Postgres checkpointer is on: each of the ~8 steps then
 * waits ~0.3–0.4 s for a Neon transaction
 * (≈ +3 s per question, +20%). This wrapper serves every read/write from an
 * in-memory saver for the duration of the run and replays the writes to the
 * durable saver in the background, in order. The graph never awaits Neon;
 * replay/resume still works (memory first, then Postgres); a finished run is
 * released from memory once its writes have flushed.
 *
 * Trade-off, stated: a process crash between a step and its background flush
 * loses that step's checkpoint (resume re-enters one node earlier). That's
 * the right trade for an interactive answer path.
 */
import { BaseCheckpointSaver, MemorySaver, type Checkpoint, type CheckpointMetadata, type CheckpointTuple } from "@langchain/langgraph";
import type { RunnableConfig } from "@langchain/core/runnables";

type ListOptions = Parameters<BaseCheckpointSaver["list"]>[1];
type ChannelVersions = Parameters<BaseCheckpointSaver["put"]>[3];
type PendingWrites = Parameters<BaseCheckpointSaver["putWrites"]>[1];

export class WriteBehindSaver extends BaseCheckpointSaver {
  private readonly mem = new MemorySaver();
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;

  constructor(
    private readonly inner: BaseCheckpointSaver,
    private readonly onError: (err: unknown) => void = () => {},
  ) {
    super(inner.serde);
  }

  /** Number of background writes not yet flushed (observability / tests). */
  get pending(): number {
    return this.queued;
  }

  private enqueue(fn: () => Promise<unknown>): void {
    this.queued++;
    this.tail = this.tail
      .then(fn)
      .catch(this.onError)
      .then(() => {
        this.queued--;
      });
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    return (await this.mem.getTuple(config)) ?? (await this.inner.getTuple(config));
  }

  async *list(config: RunnableConfig, options?: ListOptions): AsyncGenerator<CheckpointTuple> {
    let any = false;
    for await (const t of this.mem.list(config, options)) {
      any = true;
      yield t;
    }
    if (!any) yield* this.inner.list(config, options);
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const next = await this.mem.put(config, checkpoint, metadata);
    // Snapshot now: the graph mutates some channel values in place later
    // (draft.iterations, the viz fallbacks) and the durable write happens after.
    const frozen = structuredClone(checkpoint);
    this.enqueue(() => this.inner.put(config, frozen, metadata, newVersions));
    return next;
  }

  async putWrites(config: RunnableConfig, writes: PendingWrites, taskId: string): Promise<void> {
    await this.mem.putWrites(config, writes, taskId);
    const frozen = structuredClone(writes);
    this.enqueue(() => this.inner.putWrites(config, frozen, taskId));
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.mem.deleteThread(threadId);
    this.enqueue(() => this.inner.deleteThread(threadId));
  }

  /** Resolve once every queued background write has been attempted. */
  flush(): Promise<void> {
    return this.tail;
  }

  /** After a run: wait for its writes to land, then drop it from memory (Postgres is the durable copy). */
  async release(threadId: string): Promise<void> {
    await this.flush();
    await this.mem.deleteThread(threadId);
  }
}
