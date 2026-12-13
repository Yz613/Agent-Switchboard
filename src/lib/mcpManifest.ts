import type { MCPToolInfo, MCPToolInputSchema } from '../types';

export const MAX_VERIFIED_MCP_TOOLS = 40;
const MAX_TOOL_NAME_LENGTH = 120;
const MAX_TOOL_DESCRIPTION_LENGTH = 400;
const MAX_SCHEMA_PROPERTIES = 30;
const MAX_SCHEMA_REQUIRED = 30;
const MAX_PROP_KEY_LENGTH = 80;
const MAX_PROP_TYPE_LENGTH = 40;
const MAX_PROP_DESC_LENGTH = 200;

function sanitizeInputSchema(raw: unknown): MCPToolInputSchema | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const sanitized: MCPToolInputSchema = {};

  if (typeof record.type === 'string' && record.type.trim()) {
    sanitized.type = record.type.trim().slice(0, MAX_PROP_TYPE_LENGTH);
  }

  if (record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)) {
    const cleanProps: Record<string, { type?: string; description?: string }> = {};
    let count = 0;
    for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
      if (count >= MAX_SCHEMA_PROPERTIES) break;
      const cleanKey = key.trim().slice(0, MAX_PROP_KEY_LENGTH);
      if (!cleanKey) continue;
      const propObj: { type?: string; description?: string } = {};
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const propRec = value as Record<string, unknown>;
        if (typeof propRec.type === 'string' && propRec.type.trim()) {
          propObj.type = propRec.type.trim().slice(0, MAX_PROP_TYPE_LENGTH);
        }
        if (typeof propRec.description === 'string' && propRec.description.trim()) {
          propObj.description = propRec.description.trim().slice(0, MAX_PROP_DESC_LENGTH);
        }
      }
      cleanProps[cleanKey] = propObj;
      count += 1;
    }
    if (Object.keys(cleanProps).length > 0) {
      sanitized.properties = cleanProps;
    }
  }

  if (Array.isArray(record.required)) {
    const seenReq = new Set<string>();
    const cleanRequired: string[] = [];
    for (const item of record.required) {
      if (cleanRequired.length >= MAX_SCHEMA_REQUIRED) break;
      if (typeof item !== 'string') continue;
      const cleanItem = item.trim().slice(0, MAX_PROP_KEY_LENGTH);
      if (!cleanItem || seenReq.has(cleanItem)) continue;
      seenReq.add(cleanItem);
      cleanRequired.push(cleanItem);
    }
    if (cleanRequired.length > 0) {
      sanitized.required = cleanRequired;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function sanitizeVerifiedMcpTools(tools: ReadonlyArray<Partial<MCPToolInfo>>): MCPToolInfo[] {
  if (!Array.isArray(tools)) return [];
  const seen = new Set<string>();
  const result: MCPToolInfo[] = [];

  for (const tool of tools) {
    if (result.length >= MAX_VERIFIED_MCP_TOOLS) break;
    if (!tool || typeof tool !== 'object') continue;
    const name = typeof tool.name === 'string' ? tool.name.trim().slice(0, MAX_TOOL_NAME_LENGTH) : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const description =
      typeof tool.description === 'string'
        ? tool.description.trim().slice(0, MAX_TOOL_DESCRIPTION_LENGTH)
        : '';

    const entry: MCPToolInfo = { name, description };
    const inputSchema = sanitizeInputSchema(tool.inputSchema);
    if (inputSchema) {
      entry.inputSchema = inputSchema;
    }
    result.push(entry);
  }

  return result;
}
