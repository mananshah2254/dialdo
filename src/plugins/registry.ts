import type { ToolDefinition } from "../types.js";

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition) {
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string) { return this.tools.get(name); }
  list() { return [...this.tools.values()]; }
  publicDefinitions() {
    return this.list().map(({ name, description, risk, inputSchema }) => ({ name, description, risk, inputSchema }));
  }
}
