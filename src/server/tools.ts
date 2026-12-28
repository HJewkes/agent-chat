import type { BrokerClient } from '../client/broker-client.js'
import type { CodexCaller } from './codex-thread.js'
import { subagentRefusal } from './codex-subagent.js'
import { invokeTool, text, toolDefinition, type ToolContext } from './command.js'
import { chatRegister } from './commands/chat-register.js'
import { chatStatus } from './commands/chat-status.js'
import { chatList } from './commands/chat-list.js'
import { chatSend } from './commands/chat-send.js'
import { agentResume } from './commands/agent-resume.js'
import { agentProfiles } from './commands/agent-profiles.js'
import { agentList } from './commands/agent-list.js'
import { agentBackground } from './commands/agent-background.js'
import { agentSurface } from './commands/agent-surface.js'
import { chatInbox } from './commands/chat-inbox.js'
import { chatActivity } from './commands/chat-activity.js'
import { agentLogs } from './commands/agent-logs.js'
import { chatTranscript } from './commands/chat-transcript.js'
import { sessionBudget } from './commands/session-budget.js'
import { chatBroadcast } from './commands/chat-broadcast.js'
import { chatAsk } from './commands/chat-ask.js'
import { chatEndorse } from './commands/chat-endorse.js'
import { chatDecide } from './commands/chat-decide.js'
import { chatNotify } from './commands/chat-notify.js'
import { chatClaim } from './commands/chat-claim.js'
import { chatRelease } from './commands/chat-release.js'
import { chatTag } from './commands/chat-tag.js'
import { chatSubscribe, chatUnsubscribe } from './commands/subscriptions.js'
import { agentSpawn } from './commands/agent-spawn.js'
import { agentTeleport } from './commands/agent-teleport.js'
import { operatorBrief } from './commands/operator-brief.js'
import { TOOL_COMMANDS } from './commands/index.js'

/**
 * Ceiling on the JSON bytes of the listed tools, which every session pays for; 32.5 kB measured on 2026-10-05.
 * Raised 500 B on 2026-10-12 for chat_ask's routing meta (TP-695 a), which main left no room for.
 * Raised 500 B on 2026-10-21 for operator_brief (CC-1551), which main left no room for.
 * Raised 300 B on 2026-10-28 for agent_spawn's slice and route_override (CC-1666), which main left no room for.
 * Raised 100 B on 2026-12-26 for agent_spawn's keep_warm (CC-1754), which main left no room for.
 */
export const TOOL_CATALOGUE_MAX_BYTES = 37_400

export const TOOL_DEFINITIONS = [
  toolDefinition(chatRegister),
  toolDefinition(chatStatus),
  toolDefinition(chatList),
  toolDefinition(chatClaim),
  toolDefinition(chatRelease),
  toolDefinition(chatSend),
  toolDefinition(chatTag),
  toolDefinition(chatActivity),
  toolDefinition(chatBroadcast),
  toolDefinition(chatAsk),
  toolDefinition(chatEndorse),
  toolDefinition(chatDecide),
  toolDefinition(chatNotify),
  toolDefinition(chatInbox),
  toolDefinition(chatSubscribe),
  toolDefinition(chatUnsubscribe),
  toolDefinition(agentSpawn),
  toolDefinition(agentTeleport),
  toolDefinition(agentSurface),
  toolDefinition(agentResume),
  toolDefinition(agentBackground),
  toolDefinition(agentProfiles),
  toolDefinition(agentList),
  toolDefinition(agentLogs),
  toolDefinition(chatTranscript),
  toolDefinition(sessionBudget),
  toolDefinition(operatorBrief),
] as const

/** Tracks the registered name purely so chat_list can mark which entry is us. */
export class ToolHandler {
  private registeredName: string | null
  /** True when the name came from the spawn environment rather than the model. */
  private readonly nameIsFixed: boolean

  /**
   * `spawnedName` seeds the handler for an agent the broker already registered
   * from its environment. Without it the broker knows the agent's name and the
   * handler does not, so `chat_send` would refuse with "call chat_register
   * first" while the agent looked perfectly registered to every peer — visible
   * to everyone, able to answer no one.
   */
  constructor(
    private readonly broker: BrokerClient,
    spawnedName?: string,
    /**
     * A name reclaimed by `readopt` (CC-31), for a session whose MCP subprocess
     * was replaced. Seeded for the same reason as `spawnedName` and NOT fixed:
     * this session chose its own name once and may legitimately choose again,
     * whereas a spawned agent's name was promised to peers before it ran.
     */
    readoptedName?: string,
    /** The session's one `ContextHinter.hint`, so a pull and a push share one once-per-crossing state. */
    private readonly contextHint?: () => string | undefined,
    /** CC-1455, CC-1509: the spool this server writes for a print-mode or Codex host, if it spools. */
    private readonly inboxSpool?: string,
    private readonly queue?: ToolContext['queue'],
  ) {
    this.registeredName = spawnedName ?? readoptedName ?? null
    this.nameIsFixed = spawnedName !== undefined
  }

  /** BS-48: a name the server registered after a late connect; a name the model chose meanwhile wins. */
  adoptIfUnnamed(name: string): void {
    this.registeredName ??= name
  }

  /** CC-1765: the broker holds this session under `name` now, which replaces a derived one. */
  adoptRegistered(name: string): void {
    this.registeredName = name
  }

  /** The name this session is registered under, as far as this process knows. */
  name(): string | null {
    return this.registeredName
  }

  private context(): ToolContext {
    return {
      warnings: [],
      format: 'human',
      broker: this.broker,
      registeredName: this.registeredName,
      ...(this.contextHint ? { contextHint: this.contextHint } : {}),
      ...(this.inboxSpool === undefined ? {} : { inboxSpool: this.inboxSpool }),
      ...(this.queue === undefined ? {} : { queue: this.queue }),
      session: {
        name: () => this.registeredName,
        fixed: this.nameIsFixed,
        adopt: name => {
          this.registeredName = name
        },
      },
    }
  }

  /** CC-1773: a sub-agent holds no name, so nothing it reads is marked as its own. */
  private contextFor(caller: CodexCaller): ToolContext {
    return caller === 'main' ? this.context() : { ...this.context(), registeredName: null }
  }

  async handle(name: string, args: Record<string, unknown>, caller: CodexCaller = 'main') {
    const tool = TOOL_COMMANDS.get(name)
    if (tool === undefined) throw new Error(`unknown tool: ${name}`)
    const refusal = caller === 'subagent' ? subagentRefusal(name) : undefined
    if (refusal !== undefined) return text(refusal)
    // Optional: tool tests hand in a partial broker, and a missing reader means no refusal was heard.
    const skew = this.broker.protocolSkew?.()
    if (skew === undefined) return invokeTool(tool, args, this.contextFor(caller))
    try {
      return withSkew(await invokeTool(tool, args, this.contextFor(caller)), skew)
    } catch (err) {
      throw new Error(`${(err as Error).message}\n\n${skewNotice(skew)}`, { cause: err })
    }
  }
}

/** CC-1728: a broker that refused this build is why the tool failed, whatever the tool says. */
const skewNotice = (skew: string): string => `agent-chat build too old for this broker: ${skew}`

function withSkew(result: Awaited<ReturnType<typeof invokeTool>>, skew: string) {
  return { ...result, content: [...result.content, { type: 'text' as const, text: skewNotice(skew) }] }
}
