import { chatInbox } from './commands/chat-inbox.js'

/**
 * CC-1773: what a Codex sub-agent thread may do on the bus. It has no session of its own, and the
 * broker takes an unregistered connection for the human, so a tool that writes would act in the
 * human's name. Only the tools listed here run; the rest answer with who can do it instead.
 */
const READ_TOOLS: ReadonlySet<string> = new Set([
  'chat_list',
  'chat_activity',
  'chat_transcript',
  'agent_list',
  'agent_logs',
  'agent_profiles',
  'session_budget',
  'operator_brief',
])

const NO_INBOX =
  'This is a Codex sub-agent thread, so it has no agent-chat inbox and no messages are waiting for it. ' +
  'Messages from other sessions go to the thread that started you.'

/** The answer to a call this sub-agent may not make; undefined when the tool may run. */
export function subagentRefusal(tool: string): string | undefined {
  if (READ_TOOLS.has(tool)) return undefined
  if (tool === chatInbox.name) return NO_INBOX
  return (
    `${tool} did nothing: this is a Codex sub-agent thread, which has no name on agent-chat for others to ` +
    'see or answer. Report to the thread that started you, and let it make this call.'
  )
}
