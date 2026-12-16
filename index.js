/**
 * Auto-discover project-level MCP servers declared in `.agents/mcp.json` and
 * mount them inside each agent session's Cordis scope, so servers apply only
 * to sessions working in that project and disconnect when the agent ends.
 *
 * The file uses the common `mcpServers` layout (Claude Code / Codex style):
 * entries with `command` become stdio servers, entries with `url` become
 * Streamable HTTP servers. Invalid entries are logged and skipped; a broken
 * server never blocks the others or the session.
 *
 * A Typert Remote service (`ctx.mcpAutoload`) exposes what each live session
 * mounted, with every registered tool's name, description, and parameter
 * schema, so the Web UI can render an inventory panel.
 *
 * @module dsh-mcp-autoload
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { setManifestServerEnabled } from './manifest.js'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'mcp-autoload'

/** Upper bound for the discovered config file, guarding against giant files. */
const MAX_CONFIG_BYTES = 1_048_576

/** Valid `serverName` for the MCP client, below its public tool-name budget. */
const VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** Public tool-name prefix the MCP bridge registers under. */
const MCP_TOOL_PREFIX = 'mcp__'

// ---- Config ----

/**
 * Plugin configuration.
 */
export const Config = Schema.object({
  /** Path of the server manifest, absolute or relative to the project root. */
  configPath: Schema.string().default('.agents/mcp.json'),
  /** Directory entries that identify the project root while walking upward. */
  projectRootMarkers: Schema.array(Schema.string()).default(['.git']),
})

// ---- Per-agent mount record ----

/**
 * Typert Remote service exposing each live session's mounted MCP servers and
 * their registered tools. Reads tool schemas live at query time so re-syncs
 * (server-side tool-list changes) are reflected without bookkeeping.
 */
export class McpAutoloadService extends TypertRemoteService {
  /** Reads the tool registry and the live agent registry at query time. */
  static inject = ['agents', 'tools']

  /** Live agents' mount records keyed by agent object identity. */
  _agents = new Map()

  /** Agents whose project discovery/mount is still in flight. */
  _pending = new Set()

  /** Active toggles keyed by session and raw server name. */
  _pendingToggles = new Set()

  constructor(ctx) {
    super(ctx, 'mcpAutoload')
  }

  /**
   * Record one agent's mounts (called by the plugin after mounting settles).
   * A discovery that settles after its session was disposed must not resurrect
   * it: the map entry would never be forgotten again. The registry identity is
   * compared, not mere presence, because a rebuilt session is a new agent
   * object while the id stays the same.
   */
  record(agent, mounts) {
    if (this.ctx.get('agents')?.get(agent.id) !== agent) return
    this._agents.set(agent, mounts)
  }

  /**
   * Patch one already-recorded mount row when that server's own handshake
   * settles, so a slow server never holds back the rows of the fast ones.
   * Carries the same liveness + identity guard as {@link record}: a handshake
   * can settle long after its session was disposed.
   */
  updateMount(agent, rawName, patch) {
    if (this.ctx.get('agents')?.get(agent.id) !== agent) return
    const recorded = this._agents.get(agent)
    const mount = recorded?.mounts.find(item => item.rawName === rawName)
    if (mount === undefined) return
    Object.assign(mount, patch)
  }

  /** Mark one agent's discovery as in flight, so status reports `loading`. */
  beginDiscovery(agent) {
    this._pending.add(agent)
  }

  /** Mark one agent's discovery as settled, whatever its outcome was. */
  endDiscovery(agent) {
    this._pending.delete(agent)
  }

  /** Forget one agent (called from its disposal effect). */
  forget(agent) {
    this._agents.delete(agent)
    this._pending.delete(agent)
  }

  /** Toggle one project server. The Web UI calls this on click, without a confirmation dialog. */
  async setEnabled(sessionId, rawName, enabled) {
    if (typeof rawName !== 'string' || rawName.length === 0 || typeof enabled !== 'boolean') {
      throw new Error('invalid MCP toggle request')
    }
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (agent === undefined) throw new Error('session is unavailable')
    const recorded = this._agents.get(agent)
    if (recorded?.manifestPath == null) throw new Error('project MCP manifest is unavailable for this session')
    if (agent.ctx.fiber.uid === null) throw new Error('this session is shutting down')
    const pendingKey = `${sessionId}\u0000${rawName}`
    if (this._pendingToggles.has(pendingKey)) throw new Error('this MCP server is already being updated')
    this._pendingToggles.add(pendingKey)
    try {
      const mount = recorded.mounts.find(item => item.rawName === rawName)
      if (mount === undefined) throw new Error('MCP server is not part of this project manifest')
      if (mount.mountError && mount.transport === 'unknown') throw new Error(`MCP server is invalid: ${mount.mountError}`)
      if (mount.enabled === enabled && (enabled === false || mount.mounted)) return { changed: false }

      if (!enabled) {
        // Unmount first: if that fails the manifest is untouched and still truthful.
        await mount.fiber?.dispose()
        mount.mounted = false
        mount.fiber = undefined
        const { backupPath, entry } = await setManifestServerEnabled(recorded.manifestPath, rawName, false)
        mount.entry = entry
        mount.enabled = false
        return { changed: true, enabled, backupPath }
      }

      const previousEnabled = mount.enabled
      const { backupPath, entry } = await setManifestServerEnabled(recorded.manifestPath, rawName, true)
      mount.entry = entry
      mount.enabled = true
      mount.mounted = false
      mount.mountError = ''
      try {
        const serverName = normalizeServerName(rawName)
        const translation = translateEntry(entry, serverName, recorded.sessionCwd)
        if (translation === null) throw new Error('MCP server remains disabled by its manifest entry')
        mount.transport = translation.transport
        mount.target = translation.target
        const fiber = agent.ctx.plugin(McpClient, translation.config)
        await fiber
        mount.fiber = fiber
        mount.serverName = serverName
        mount.mounted = true
        mount.mountError = ''
        mount.transport = translation.transport
        mount.target = translation.target
      } catch (error) {
        mount.mountError = String(error)
        if (previousEnabled === false) {
          // The manifest was already rewritten; put it back so the file never
          // claims a state this session could not actually mount.
          try {
            const restored = await setManifestServerEnabled(recorded.manifestPath, rawName, false)
            mount.entry = restored.entry
            mount.enabled = false
          } catch (rollbackError) {
            mount.mountError = `${mount.mountError} (manifest rollback failed: ${String(rollbackError)})`
          }
        }
        throw error
      }
      return { changed: true, enabled, backupPath }
    } finally {
      this._pendingToggles.delete(pendingKey)
    }
  }

  /**
   * The `mcpAutoload/status` Remote invocation: one session's mounted servers
   * and every registered tool with name, description, and parameter schema.
   * User-level (profile-configured) servers appear alongside project ones,
   * marked by origin.
   */
  status(sessionId) {
    const agents = this.ctx.get('agents')
    const agent = agents?.get(sessionId)
    const recorded = agent === undefined ? undefined : this._agents.get(agent)
    const projectNames = new Set(recorded?.mounts.filter(mount => mount.mounted).map(mount => mount.serverName) ?? [])
    const servers = []
    // Read the registry once per snapshot: a row is filled from the same listing.
    const schemas = agent === undefined ? [] : toolSchemasOf(this.ctx, agent)
    if (recorded !== undefined && agent !== undefined) {
      for (const mount of recorded.mounts) {
        servers.push(viewOf(mount, 'project', mount.mounted ? toolsOf(schemas, mount.serverName) : []))
      }
    }
    // User-level: mcp__ tools visible to this agent whose server is not a project mount.
    if (agent !== undefined) {
      const seen = new Set(projectNames)
      for (const group of groupToolsByServer(schemas)) {
        if (seen.has(group.serverName)) continue
        seen.add(group.serverName)
        servers.push(viewOf({
          serverName: group.serverName,
          rawName: '',
          enabled: true,
          mounted: true,
          mountError: '',
          origin: 'user',
          transport: 'unknown',
          target: '',
        }, 'user', group.tools))
      }
    }
    return {
      sessionId,
      manifestPath: recorded?.manifestPath ?? null,
      // Not live yet, or discovery has not settled: the list below is incomplete.
      loading: agent === undefined || this._pending.has(agent),
      servers,
    }
  }
}

/**
 * Read one scope's registered model-facing tool schemas.
 *
 * DSH 0.2 exposed `ctx.tools.schemas(scope)`; DSH 0.3 replaced it with
 * `ctx.tools.getAll(scope)`, which returns whole definitions. Both carry the
 * `name`, `description`, and `parameters` this plugin reads, so either answers.
 * A registry that cannot answer (no selected root, ambiguous names) yields no
 * tools instead of failing the whole inventory.
 */
function toolSchemasOf(ctx, scope) {
  const tools = ctx.tools
  if (tools === undefined || tools === null) return []
  try {
    if (typeof tools.schemas === 'function') return tools.schemas(scope) ?? []
    if (typeof tools.getAll === 'function') return tools.getAll(scope) ?? []
  } catch (error) {
    ctx.logger.warn(`mcp-autoload: reading the tool registry failed: ${String(error)}`)
    return []
  }
  return []
}

/** Read one server's registered `mcp__<server>__*` tool views. */
function toolsOf(schemas, serverName) {
  const views = []
  for (const schema of schemas) {
    const name = typeof schema.name === 'string' ? schema.name : ''
    if (!name.startsWith(`${MCP_TOOL_PREFIX}${serverName}__`)) continue
    views.push({
      name,
      description: typeof schema.description === 'string' ? schema.description : '',
      parametersJson: JSON.stringify(schema.parameters ?? {}),
    })
  }
  return views.sort((left, right) => left.name < right.name ? -1 : 1)
}

/** Group one scope's registered mcp__ tools by server segment. */
function groupToolsByServer(schemas) {
  const groups = new Map()
  for (const schema of schemas) {
    const name = typeof schema.name === 'string' ? schema.name : ''
    if (!name.startsWith(MCP_TOOL_PREFIX)) continue
    const rest = name.slice(MCP_TOOL_PREFIX.length)
    const sep = rest.indexOf('__')
    const serverName = sep === -1 ? '' : rest.slice(0, sep)
    // A bare `mcp__` name has no server segment — not a bridge registration.
    if (serverName === '' || !VALID_SERVER_NAME.test(serverName)) continue
    const group = groups.get(serverName) ?? []
    group.push({
      name,
      description: typeof schema.description === 'string' ? schema.description : '',
      parametersJson: JSON.stringify(schema.parameters ?? {}),
    })
    groups.set(serverName, group)
  }
  return [...groups.entries()]
    .map(([serverName, tools]) => ({ serverName, tools: tools.sort((left, right) => left.name < right.name ? -1 : 1) }))
    .sort((left, right) => left.serverName < right.serverName ? -1 : 1)
}

/** Compose one server view row. */
function viewOf(mount, origin, tools) {
  return {
    serverName: mount.serverName,
    rawName: mount.rawName ?? '',
    origin,
    enabled: mount.enabled ?? true,
    mounted: mount.mounted ?? true,
    mountError: mount.mountError ?? '',
    transport: mount.transport,
    target: mount.target,
    toolCount: tools.length,
    tools,
  }
}

// ---- Discovery helpers ----

/** Whether one error is a cancellation rather than a failure. */
function isAbortError(error) {
  return error !== null && typeof error === 'object' && error.name === 'AbortError'
}

/** Whether one path exists (file or directory); missing paths are not errors. */
async function pathExists(path, signal) {
  signal?.throwIfAborted()
  try {
    await stat(path)
    return true
  } catch (error) {
    signal?.throwIfAborted()
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Walk upward to the first directory containing a configured root marker.
 * Returns the start directory when no marker exists (matches DSH's
 * agent-instructions behavior).
 */
async function findProjectRoot(cwd, markers, signal) {
  let current = resolve(cwd)
  for (;;) {
    for (const marker of markers) {
      if (await pathExists(join(current, marker), signal)) return current
    }
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

/** Read and parse the manifest; returns undefined when it does not exist. */
async function readManifest(path, signal) {
  signal?.throwIfAborted()
  const info = await stat(path).catch((error) => {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info === undefined) return undefined
  if (info.size > MAX_CONFIG_BYTES) {
    throw new Error(`manifest exceeds ${MAX_CONFIG_BYTES} bytes: ${path}`)
  }
  return JSON.parse(await readFile(path, 'utf8'))
}

/** Validate the manifest shape and return its `mcpServers` record. */
function parseServers(raw, path) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${path}: root must be a JSON object`)
  }
  const servers = raw.mcpServers
  if (servers === undefined) throw new Error(`${path}: "mcpServers" field is missing`)
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`${path}: "mcpServers" must be an object`)
  }
  return servers
}

/** Produce a stable MCP tool namespace from a human-readable server name. */
function normalizeServerName(name) {
  // oxlint-disable-next-line no-control-regex -- control characters are invalid MCP identifiers.
  if (name.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('invalid server name')
  }
  if (VALID_SERVER_NAME.test(name)) return name
  const slug = name.normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20) || 'server'
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return `${slug}_${digest}`.slice(0, 32)
}

/** Return a string record, or undefined when the value is absent. */
function optionalRecord(value, field) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`"${field}" must be an object`)
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw new Error(`"${field}.${key}" must be a string`)
    out[key] = item
  }
  return out
}

/** Return a string array, or undefined when the value is absent. */
function optionalStringArray(value, field) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`"${field}" must be an array`)
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`"${field}[${index}]" must be a string`)
    return item
  })
}

/** One translated entry: the client config plus its display target. */

/**
 * Translate one `mcpServers` entry into an MCP client config, or `null` when
 * the entry is disabled. `command` selects stdio; `url` selects Streamable
 * HTTP. `type: 'sse'` is rejected because the DSH MCP client has no SSE
 * transport.
 */
function translateEntry(entry, serverName, sessionCwd) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('entry must be an object')
  }
  if (entry.disabled === true || entry.enabled === false) return null
  const declared = entry.type
  if (declared !== undefined && declared !== 'stdio' && declared !== 'http') {
    throw new Error(`transport type "${declared}" is not supported (stdio, http)`)
  }
  if (entry.url !== undefined) {
    if (typeof entry.url !== 'string' || !/^https?:\/\//i.test(entry.url)) {
      throw new Error('"url" must be an absolute http(s) URL')
    }
    const headers = optionalRecord(entry.headers, 'headers')
    return {
      config: McpClient.Config({
        transport: 'streamable-http',
        serverName,
        url: entry.url,
        ...(headers === undefined ? {} : { headers }),
      }),
      transport: 'streamable-http',
      target: entry.url,
    }
  }
  if (entry.command !== undefined) {
    if (typeof entry.command !== 'string' || entry.command.length === 0) {
      throw new Error('"command" must be a non-empty string')
    }
    const args = optionalStringArray(entry.args, 'args')
    const env = optionalRecord(entry.env, 'env')
    return {
      config: McpClient.Config({
        transport: 'stdio',
        serverName,
        command: entry.command,
        args: args ?? [],
        env: env ?? {},
        cwd: sessionCwd,
      }),
      transport: 'stdio',
      target: [entry.command, ...(args ?? [])].join(' '),
    }
  }
  throw new Error('entry needs "command" (stdio) or "url" (http)')
}

// ---- Plugin apply ----

/**
 * Build the inventory row recorded before a server is mounted, so `status` can
 * list the whole manifest while the handshakes are still in flight. Never
 * throws: a raw name that cannot be normalized keeps its raw form and carries
 * the normalization error, because one broken entry must not hide the others.
 */
function placeholderMount(rawName, entry) {
  const validEntry = entry !== null && typeof entry === 'object' && !Array.isArray(entry)
  let serverName = rawName
  let mountError = ''
  try {
    serverName = normalizeServerName(rawName)
  } catch (error) {
    mountError = String(error)
  }
  return {
    serverName,
    rawName,
    enabled: !validEntry || (entry.disabled !== true && entry.enabled !== false),
    mounted: false,
    mountError,
    transport: entry?.url === undefined ? 'stdio' : 'streamable-http',
    target: entry?.url ?? [entry?.command, ...(Array.isArray(entry?.args) ? entry.args : [])].filter(Boolean).join(' '),
    entry,
    fiber: undefined,
  }
}

/**
 * Discover one agent's project manifest and mount its servers inside that
 * agent's own scope, then record the outcome on the inventory service.
 *
 * Never await this from an `agent/created` listener: the kernel awaits every
 * listener serially, and mounting blocks until the MCP handshake completes.
 * Callers use fire-and-forget and let the service's `loading` flag report
 * progress.
 *
 * @param ctx - plugin context.
 * @param config - resolved plugin configuration.
 * @param service - the `mcpAutoload` inventory service.
 * @param agent - the agent whose session owns the mounts.
 * @param signal - optional cancellation signal from the creation announcement.
 * @param options - `skipMounted` rebuilds the record of servers already bridged
 *   into this agent without remounting them: a remount would change the tool
 *   definitions and invalidate the model's prompt-prefix cache.
 */
async function discoverForAgent(ctx, config, service, agent, signal, options = {}) {
  const label = 'mcp-autoload'
  if (ctx.fiber.uid === null) return
  // Marked before the first await, so a status query racing this call already
  // reports `loading` rather than an inventory that only looks complete.
  service.beginDiscovery(agent)
  let recorded = false
  try {
    // Forget the record when the agent goes away (plugin unload does not
    // dispose agent.ctx effects by itself, so own the cleanup explicitly).
    const bound = agent
    agent.ctx.effect(() => () => service.forget(bound), `${label}.inventory`)
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory === undefined) {
      ctx.logger.warn(`${label}: no working-directory provider; project MCP discovery is inactive`)
      return
    }
    const sessionCwd = await workingDirectory.ensure(agent, signal)
    const projectRoot = await findProjectRoot(sessionCwd, config.projectRootMarkers, signal)
    const manifestPath = isAbsolute(config.configPath)
      ? config.configPath
      : join(projectRoot, config.configPath)
    const raw = await readManifest(manifestPath, signal)
    if (raw === undefined) return
    const servers = parseServers(raw, manifestPath)

    // Publish the whole manifest before any handshake starts: the panel lists
    // every declared server right away (disabled ones included, mounted:false),
    // and each row below is filled in as soon as its own server settles.
    const entries = Object.entries(servers)
    const mounts = entries.map(([rawName, entry]) => placeholderMount(rawName, entry))
    service.record(agent, { manifestPath, mounts, sessionCwd })
    recorded = true

    const settled = await Promise.allSettled(entries.map(async ([rawName, entry], index) => {
      const mount = mounts[index]
      if (!mount.enabled) return
      if (mount.mountError !== '') {
        // The raw name could not be normalized, so no client can be configured.
        ctx.logger.error(`${label}: skipping "${rawName}" from ${manifestPath}: ${mount.mountError}`)
        return
      }
      // Backfill path only: this server is already bridged into the agent, so
      // keep the live mount and rebuild only the inventory record.
      if (options.skipMounted === true && toolsOf(toolSchemasOf(service.ctx, agent), mount.serverName).length > 0) {
        mount.mounted = true
        service.updateMount(agent, rawName, { mounted: true })
        return
      }
      try {
        const translation = translateEntry(entry, mount.serverName, sessionCwd)
        if (translation === null) return
        mount.transport = translation.transport
        mount.target = translation.target
        mount.fiber = agent.ctx.plugin(McpClient, translation.config)
        await mount.fiber
        mount.mounted = true
        mount.mountError = ''
        service.updateMount(agent, rawName, {
          mounted: true,
          mountError: '',
          transport: translation.transport,
          target: translation.target,
        })
      } catch (error) {
        mount.mountError = String(error)
        if (mount.fiber !== undefined) await mount.fiber.dispose().catch(() => {})
        service.updateMount(agent, rawName, { mounted: false, mountError: mount.mountError })
        ctx.logger.error(`${label}: skipping "${rawName}" from ${manifestPath}: ${String(error)}`)
      }
    }))

    // Safety net for anything that escaped one row's own handling: a server
    // that failed without a reason would look unmounted forever.
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected' && mounts[index].mountError === '') {
        const rawName = entries[index][0]
        mounts[index].mountError = String(outcome.reason)
        service.updateMount(agent, rawName, { mountError: mounts[index].mountError })
        ctx.logger.error(`${label}: skipping "${rawName}" from ${manifestPath}: ${String(outcome.reason)}`)
      }
    }
    if (mounts.length > 0) {
      ctx.logger.info(`${label}: mounted ${mounts.map(mount => mount.serverName).join(', ')} from ${manifestPath}`)
    }
  } catch (error) {
    if (isAbortError(error)) return
    // Contained: a broken manifest or missing service never blocks the agent.
    ctx.logger.error(`${label}: discovery failed: ${String(error)}`)
    if (!recorded) service.record(agent, { manifestPath: null, mounts: [] })
  } finally {
    service.endDiscovery(agent)
  }
}

/**
 * Mount every discovered server inside each new agent's scope and expose the
 * per-session inventory through the `mcpAutoload` Remote service.
 *
 * @param ctx - plugin context.
 * @param config - resolved plugin configuration.
 */
export async function apply(ctx, config) {
  // Service Provider — mounts the inventory service (a TypertRemoteService:
  // registering the Cordis service also binds it to the Typert Gateway).
  await ctx.plugin(McpAutoloadService)
  // Mounting opens an await window; a remount runs this whole path again.
  if (ctx.fiber.uid === null) return
  const service = ctx.get('mcpAutoload')

  // Fire-and-forget: the kernel awaits every `agent/created` listener serially,
  // so awaiting the mount here would block the new session until the MCP
  // handshake (up to its full timeout) finished. The listener returns
  // synchronously; `loading` on the status snapshot reports progress instead.
  ctx.on('agent/created', ({ agent, signal }) => {
    void discoverForAgent(ctx, config, service, agent, signal)
      .catch((error) => {
        ctx.logger.error(`mcp-autoload: discovery for agent "${agent.id}" failed: ${String(error)}`)
      })
  })

  // Backfill: an agent that was already live when this plugin loaded — the
  // session was resumed before the plugin, or the plugin was reloaded or
  // upgraded — never receives `agent/created`, so its panel would report an
  // empty inventory. Discover those agents once. A server already bridged into
  // the agent keeps its live mount and only gets its record rebuilt, because
  // remounting would invalidate the model's prompt-prefix cache.
  const agents = service.ctx.get('agents')
  if (agents === undefined) {
    ctx.logger.warn('mcp-autoload: no agent registry; existing sessions are not backfilled')
    return
  }
  for (const agent of agents.list()) {
    void discoverForAgent(ctx, config, service, agent, undefined, { skipMounted: true })
      .catch((error) => {
        ctx.logger.error(`mcp-autoload: backfill for agent "${agent.id}" failed: ${String(error)}`)
      })
  }
}
