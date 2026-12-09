/**
 * Models MCP Tools
 *
 * Exposes create, create-many, update and delete as MCP tools for services made by the generator
 * (ADR-008 G8, amendment 2026-12-09). Rules:
 * - Only models that mark themselves `_mcpWritable = true` get tools. The generator's model templates
 *   set the mark; hand-written models do not.
 * - The framework's own models (request logs, Trash) never get tools, marked or not.
 * - Inputs are plain field values: a field name that is, or contains, a Mongo operator (`$set`,
 *   `$where`, ...) is refused, so a tool cannot run operators or touch fields outside the record.
 * - Delete backs the record up to Trash first and deletes nothing if the backup fails.
 * - Banking data never lives in these models; anything that writes banking data goes through the
 *   CommandBus (ADR-005).
 * MCP itself stays behind the bearer token and off in production without one (src/mcp/auth.ts).
 */

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import modelsPromise from '../../../models/index.js';
import { getAllModelMetadata } from '../../utils/model-metadata.js';
import jobs from '../../../services/queue/jobs.js';
import { isSafeFieldPath } from '../../../services/query/filter.js';
import type { ModelMetadata } from '../../../types/models.js';
import type { TrashJobData } from '../../../types/queue.js';

/** Framework models MCP must never write: the request log (audit trail) and the deleted-record store. */
export const PROTECTED_MODELS: ReadonlySet<string> = new Set(['RequestLogs', 'Trash']);

/** The most records one create_many call may create. */
export const MAX_CREATE_MANY = 100;

/** The operations of a generated Mongo or API-backed model that the tools use. */
export interface WritableModel {
  _mcpWritable?: boolean;
  create: (data: object) => unknown;
  insertMany?: (docs: object[]) => unknown;
  findById: (id: string) => unknown;
  findByIdAndUpdate: (id: string, data: object, opts?: { new: boolean }) => unknown;
  findByIdAndDelete?: (id: string) => unknown;
  findByIdAndRemove?: (id: string) => unknown;
}

export type ModelToolAction = 'create' | 'create_many' | 'update' | 'delete';

export interface ModelToolInfo {
  name: string;
  description: string;
  model: string;
  action: ModelToolAction;
}

export interface ModelToolDeps {
  /** Loaded models by name (default: src/models). */
  models?: Record<string, unknown>;
  /** Model metadata (default: extracted from the loaded models). */
  metadata?: ModelMetadata[];
  /** Writes the Trash backup before a delete (default: the saveToTrash job, run in-process). */
  saveToTrash?: (entry: TrashJobData) => Promise<unknown>;
}

export function isMcpWritable(name: string, model: unknown): model is WritableModel {
  return (
    !PROTECTED_MODELS.has(name) &&
    (typeof model === 'object' || typeof model === 'function') &&
    model !== null &&
    (model as WritableModel)._mcpWritable === true &&
    typeof (model as WritableModel).create === 'function'
  );
}

function toolsFor(modelName: string, description?: string): ModelToolInfo[] {
  const lower = modelName.toLowerCase();
  return [
    { action: 'create', name: `create_${lower}`, model: modelName, description: description || `Create a new ${modelName} record` },
    {
      action: 'create_many',
      name: `create_many_${lower}`,
      model: modelName,
      description: `Create up to ${MAX_CREATE_MANY} ${modelName} records in one call. Pass an array of objects in the \`items\` argument.`
    },
    { action: 'update', name: `update_${lower}`, model: modelName, description: `Update one ${modelName} record by id` },
    {
      action: 'delete',
      name: `delete_${lower}`,
      model: modelName,
      description: `Delete one ${modelName} record by id. The record is backed up to Trash first and can be restored.`
    }
  ];
}

async function resolveDeps(deps: ModelToolDeps): Promise<Required<ModelToolDeps>> {
  return {
    models: deps.models ?? ((await modelsPromise) as Record<string, unknown>),
    metadata: deps.metadata ?? (await getAllModelMetadata()),
    saveToTrash: deps.saveToTrash ?? ((entry) => jobs.saveToTrash(entry))
  };
}

/** The tools registerModelTools registers, for /mcp/config and /mcp/info. */
export async function listModelTools(deps: ModelToolDeps = {}): Promise<ModelToolInfo[]> {
  const { models, metadata } = await resolveDeps(deps);
  return metadata.filter((meta) => isMcpWritable(meta.name, models[meta.name])).flatMap((meta) => toolsFor(meta.name, meta.description));
}

/**
 * Await a Mongoose query (lean) or an API-model thenable. The API model's `then` ignores a rejection
 * handler, so a plain `await` would never settle on an HTTP error; the returned promise is caught too.
 */
async function settle<T = unknown>(value: unknown): Promise<T> {
  const target = value && typeof (value as { lean?: unknown }).lean === 'function' ? (value as { lean: () => unknown }).lean() : value;
  if (target && typeof (target as { then?: unknown }).then === 'function') {
    return new Promise<T>((resolve, reject) => {
      const chained = (target as PromiseLike<T>).then(resolve, reject) as unknown;
      if (chained && typeof (chained as Promise<unknown>).catch === 'function') {
        (chained as Promise<unknown>).catch(reject);
      }
    });
  }
  return target as T;
}

/** Refuse field names that are, or contain, operators; `_id` is set by the database, not the caller. */
function checkFields(data: Record<string, unknown>, allowId: boolean): void {
  for (const field of Object.keys(data)) {
    if (!isSafeFieldPath(field) || (!allowId && field === '_id')) {
      throw new ToolInputError(`"${field}" is not a field that can be written`);
    }
  }
}

class ToolInputError extends Error {}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true };
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message: unknown }).message;
    return typeof message === 'string' ? message : JSON.stringify(message);
  }
  return String(err);
}

/** Run a tool body; input errors and model or HTTP errors come back as MCP error results. */
async function run(body: () => Promise<ReturnType<typeof textResult>>) {
  try {
    return await body();
  } catch (err) {
    return errorResult(describeError(err));
  }
}

/**
 * Register the write tools for every generated model. Returns the number of tools registered;
 * with none, the server does not advertise the tools capability at all.
 */
export async function registerModelTools(mcpServer: McpServer, deps: ModelToolDeps = {}): Promise<number> {
  const { models, metadata, saveToTrash } = await resolveDeps(deps);
  let registered = 0;

  for (const meta of metadata) {
    const modelName = meta.name;
    const Model = models[modelName];
    if (!isMcpWritable(modelName, Model)) continue;
    const [createTool, createManyTool, updateTool, deleteTool] = toolsFor(modelName, meta.description);

    mcpServer.registerTool(
      createTool.name,
      {
        description: createTool.description,
        inputSchema: z.record(z.unknown()),
        annotations: { readOnlyHint: false, destructiveHint: false }
      },
      async (args: Record<string, unknown> | undefined) =>
        run(async () => {
          const data = args ?? {};
          checkFields(data, false);
          return textResult(await settle(Model.create(data)));
        })
    );

    mcpServer.registerTool(
      createManyTool.name,
      {
        description: createManyTool.description,
        inputSchema: z.object({ items: z.array(z.record(z.unknown())) }),
        annotations: { readOnlyHint: false, destructiveHint: false }
      },
      async (args: { items: Record<string, unknown>[] } | undefined) =>
        run(async () => {
          const items = args?.items ?? [];
          if (items.length === 0) {
            return textResult({ created: 0, data: [], message: 'No items provided' });
          }
          if (items.length > MAX_CREATE_MANY) {
            throw new ToolInputError(`At most ${MAX_CREATE_MANY} items can be created in one call; got ${items.length}`);
          }
          items.forEach((item) => checkFields(item, false));
          const created =
            typeof Model.insertMany === 'function'
              ? await settle<unknown[]>(Model.insertMany(items))
              : await settle<unknown>(Model.create(items));
          const data = Array.isArray(created) ? created : [created];
          return textResult({ created: data.length, data });
        })
    );

    mcpServer.registerTool(
      updateTool.name,
      {
        description: updateTool.description,
        inputSchema: z.object({ id: z.string().min(1), data: z.record(z.unknown()) }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      async (args: { id: string; data: Record<string, unknown> } | undefined) =>
        run(async () => {
          const id = args?.id;
          const data = args?.data ?? {};
          if (!id) throw new ToolInputError('Missing id');
          checkFields(data, false);
          if (Object.keys(data).length === 0) throw new ToolInputError('Nothing to update');
          const updated = await settle(Model.findByIdAndUpdate(id, data, { new: true }));
          if (!updated) return errorResult(`No ${modelName} record with id ${id}`);
          return textResult(updated);
        })
    );

    mcpServer.registerTool(
      deleteTool.name,
      {
        description: deleteTool.description,
        inputSchema: z.object({ id: z.string().min(1) }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
      },
      async (args: { id: string } | undefined) =>
        run(async () => {
          const id = args?.id;
          if (!id) throw new ToolInputError('Missing id');
          const remove = Model.findByIdAndDelete ?? Model.findByIdAndRemove;
          if (!remove) return errorResult(`${modelName} does not support delete`);
          const found = await settle(Model.findById(id));
          if (!found) return errorResult(`No ${modelName} record with id ${id}`);
          // Back up first: if the backup fails, nothing is deleted.
          await saveToTrash({ service: modelName, data: found });
          await settle(remove.call(Model, id));
          return textResult(found);
        })
    );

    registered += 4;
  }

  return registered;
}
