/**
 * Outbox sinks. The queue sink hands each event to a Bull queue as one job whose id is the event id, so
 * an event the dispatcher sees twice (after a crash) is not queued twice while its job is kept. Webhook
 * fan-out (subscriptions, signing, retries; events-notifications FR-EVT-03/04) consumes that queue in P5.
 */

import type { OutboxRecord, OutboxSink } from './dispatcher.js';

export const OUTBOX_QUEUE = 'outboxEvent';

/** The part of a Bull queue the sink uses. */
export interface JobQueue {
  add(data: unknown, options: { jobId: string; removeOnComplete?: number | boolean; removeOnFail?: number | boolean }): Promise<unknown>;
}

export class QueueSink implements OutboxSink {
  readonly name = 'queue';

  constructor(private readonly queue: JobQueue) {}

  async publish(records: readonly OutboxRecord[]): Promise<void> {
    // In order, so a queue that preserves insertion order sees each tenant's events in id order.
    for (const record of records) {
      await this.queue.add(record.envelope, { jobId: record.envelope.id, removeOnComplete: 10_000, removeOnFail: false });
    }
  }
}
