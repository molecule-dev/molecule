import type { AITool } from '@molecule/api-ai'

/**
 * Multi-file batch tools prioritized ahead of single-file scalar equivalents
 * so models naturally select batched I/O first while keeping scalar tools intact.
 */
export const PREFERRED_BATCH_TOOL_ORDER: readonly string[] = [
  'write_files',
  'edit_files',
  'read_file',
]

/**
 * Return a copy of `tools` placing any present multi-file batch tools first in
 * `preferredOrder`, followed by all remaining tools in their existing order.
 *
 * @param tools - Permission-filtered tool list.
 * @param preferredOrder - Leading tool names to place first when present.
 * @returns Reordered tool array without adding or dropping any tool.
 */
export function orderToolsBatchFirst(
  tools: readonly AITool[],
  preferredOrder: readonly string[] = PREFERRED_BATCH_TOOL_ORDER,
): AITool[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const ordered: AITool[] = []
  const placed = new Set<string>()
  for (const name of preferredOrder) {
    const tool = byName.get(name)
    if (tool && !placed.has(name)) {
      ordered.push(tool)
      placed.add(name)
    }
  }
  for (const tool of tools) {
    if (!placed.has(tool.name)) {
      ordered.push(tool)
      placed.add(tool.name)
    }
  }
  return ordered
}

/** Options for exposing a small tool set while retaining access to other allowed tools. */
export interface DeferredToolCatalogOptions {
  /** The caller's current permission/mode-filtered tools. Discovery never grants access. */
  available: () => readonly AITool[]
  /** Tools offered without a discovery call, in presentation order (batch tools lead). */
  initialNames: ReadonlySet<string>
  /** Previously loaded names, in load order; useful across turns and compaction. */
  loadedNames?: readonly string[]
  /** Persist names after a successful load. No tool content is passed to this callback. */
  onLoad?: (names: string[]) => void
}

/** A provider-independent deferred catalog. The caller still executes and authorizes tools. */
export interface DeferredToolCatalog {
  loader: AITool
  /** Initial tools (batch tools first, then initialNames order), loader, then loaded tools. */
  select: () => AITool[]
}

/**
 * Offer common tools and let the model load other schemas by exact name.
 *
 * This is ordinary allowlist selection, not semantic routing or authorization.
 * Pass tools already filtered by the current mode and permissions. Loading never
 * executes a tool; the caller must keep its normal execution-time guards. Initial
 * tools place multi-file batch forms first, followed by remaining `initialNames` in
 * insertion order, then `load_tools`, then loaded schemas in request order to keep
 * the provider schema prefix stable across turns. Only names need persistence.
 *
 * @param options - Allowed tools, initial selection and optional durable load state.
 * @returns A loader tool and the current provider-facing selection.
 */
export function createDeferredToolCatalog(
  options: DeferredToolCatalogOptions,
): DeferredToolCatalog {
  const loaded = new Set(options.loadedNames)
  const available = (): readonly AITool[] =>
    options.available().filter((tool) => tool.name !== 'load_tools')
  const loader: AITool = {
    name: 'load_tools',
    get description() {
      const deferred = available().filter((tool) => !options.initialNames.has(tool.name))
      return (
        'Load additional tools by exact name before calling them (batch all needed names in one ' +
        'call; independent tool calls go in ONE response). Loading only exposes their ' +
        'schemas; it does not run them. They remain available for later requests. Other tools: ' +
        deferred
          .map(
            (tool) =>
              `${tool.name}: ${tool.description.split(/\n|(?<=[.!?])\s/)[0]!.slice(0, 160)}`,
          )
          .join('; ')
      )
    },
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Exact tool names to load together, for example ["git_push", "git_pull"].',
        },
      },
      required: ['names'],
    },
    async execute(input) {
      const names = (input as { names?: unknown } | null)?.names
      if (
        !Array.isArray(names) ||
        names.length === 0 ||
        names.some((name) => typeof name !== 'string')
      ) {
        return { error: 'names must be a nonempty array of exact tool names. Nothing was loaded.' }
      }
      const permitted = new Set(available().map((tool) => tool.name))
      const refused = names.filter((name) => !permitted.has(name))
      if (refused.length > 0) {
        return {
          error: `Tools unavailable in the current mode: ${refused.join(', ')}. Nothing was loaded.`,
        }
      }
      for (const name of names) loaded.add(name)
      options.onLoad?.([...loaded])
      return {
        loaded: [...new Set(names)],
        message: 'Schemas loaded. Call these tools with their declared arguments.',
      }
    },
  }
  return {
    loader,
    select() {
      const tools = available()
      const byName = new Map(tools.map((tool) => [tool.name, tool]))
      const initialByNameOrder: AITool[] = []
      for (const name of options.initialNames) {
        const tool = byName.get(name)
        if (tool) initialByNameOrder.push(tool)
      }
      const initial = orderToolsBatchFirst(initialByNameOrder)
      return [
        ...initial,
        loader,
        ...[...loaded].flatMap((name) => {
          const tool = byName.get(name)
          return tool && !options.initialNames.has(name) ? [tool] : []
        }),
      ]
    },
  }
}
