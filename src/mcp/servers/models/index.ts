/**
 * Models MCP Server
 *
 * MCP server exposing model data as resources, and write tools for generated services only
 * (G8, ADR-008 amendment 2026-12-09). Request logs and Trash get no tools. Nothing here writes
 * banking data: that goes through the CommandBus (ADR-005), never a model.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerModelResources } from './resources.js';
import { registerModelTools, type ModelToolDeps } from './tools.js';
import { MCPServerConfig } from '../../../types/mcp.js';
import pkg from '../../../../package.json' with { type: 'json' };

/**
 * Create and configure the Models MCP server. The tools capability is advertised only when at least
 * one generated model has tools (registerTool declares it).
 */
export async function createModelsMCPServer(config: MCPServerConfig, toolDeps: ModelToolDeps = {}): Promise<McpServer> {
  const mcpServer = new McpServer(
    {
      name: config.name || 'models-mcp-server',
      version: config.version || pkg.version
    },
    {
      capabilities: {
        resources: {}
      }
    }
  );

  await registerModelResources(mcpServer);
  await registerModelTools(mcpServer, toolDeps);

  return mcpServer;
}
