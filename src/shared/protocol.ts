// What the page and the program `qara` (the repository `qara-cli`) say to each other. Plain data; `qara-cli` holds a copy: `npm run sync` there after a change.
// The site updates by itself and the program does not, so `hello` and `outdated` must never change their form.
import type { ToolAnswer } from './tools.ts'

/** Raised when one side would no longer understand the other. */
export const PROTOCOL = 1

/** The page tries only these, in this order. */
export const PORTS = [41917, 41918, 41919]

/** Sites the program trusts without `--site`: the public one. */
export const SITES: string[] = ['https://qara.la-moore.ru']

/** The name of the program. */
export const PACKAGE = 'qara'
export const CODE_LENGTH = 6
export const isCode = (text: unknown): text is string => typeof text === 'string' && /^[0-9]{6}$/.test(text)
/** A code that links a browser. The page makes it for the command of the installer; the bridge, for a user without one. */
export const newCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10 ** CODE_LENGTH).padStart(CODE_LENGTH, '0')

export interface ToolInfo { name: string; description: string; inputSchema: object }

// ---------- the chat ----------

export type AgentId = 'claude' | 'codex'
export type ChatFileKind = 'image' | 'pdf' | 'text'
/** `found`: the program of the agent is on the computer; `files`: what may go with a message, missing in a program that knows of no files. */
export interface AgentInfo { id: AgentId; name: string; found: boolean; files?: readonly ChatFileKind[] }
/** A file of a message as the conversation shows it. `thumb`: a small picture, a `data:` address. */
export interface ChatFileInfo { kind: ChatFileKind; name: string; thumb?: string }
/** `type`: the media type; `data`: the text of a text file, base64 of the others. */
export interface ChatFile extends ChatFileInfo { type: string; data: string }

/**
 * Why the agent did not answer. `login`: it is not signed in; `missing`: its program is not found; `old`: the program must be
 * updated; `ended`: it stopped and remembers nothing of the conversation.
 */
export type ChatProblem = 'login' | 'missing' | 'old' | 'ended' | 'failed'

export type ChatItem =
  /** `id` also names the group of the undo steps made for the message. `about`: what was selected, as shown to the user. */
  | { kind: 'user'; id: string; text: string; about?: string; files?: ChatFileInfo[]; end?: 'answered' | 'stopped' | 'failed' }
  | { kind: 'agent'; text: string }
  /** A call of a tool. `title`, `action`: arguments of these names; `report`: the text of the answer. */
  | { kind: 'step'; tool: string; title?: string; action?: string; state: 'running' | 'done' | 'failed'; report?: string }
  | { kind: 'problem'; problem: ChatProblem; text?: string }

export interface ChatMessage {
  id: string
  text: string
  about?: string
  files?: ChatFile[]
  /** Data for the agent beside the words of the user: the open file, the selection. */
  context: string
}

/** `preparing`: the agent starts. */
export type ChatStatus = 'idle' | 'preparing' | 'working' | 'stopping'
export interface ChatView {
  id: string
  agents: AgentInfo[]
  /** Chosen with the first message. */
  agent: AgentId | null
  items: ChatItem[]
  /** Messages that wait for the answer to the one before. */
  queue: { id: string; text: string; about?: string; files?: ChatFileInfo[] }[]
  status: ChatStatus
}

export type FromTab =
  /** `lookedAt`: when the user last looked at the tab, 0 if never. */
  | { type: 'hello'; protocol: number; key?: string; lookedAt: number }
  | { type: 'code'; code: string }
  | { type: 'tools'; tools: readonly ToolInfo[] }
  | { type: 'looked'; at: number }
  | { type: 'answer'; id: number; answer: ToolAnswer }
  /** The user unlinks this browser. */
  | { type: 'forget' }
  /** Takes up the conversation of this tab after a reload, or begins one. */
  | { type: 'chatOpen'; id?: string }
  | { type: 'chatSend'; agent: AgentId; message: ChatMessage }
  /** Takes a message out of the queue. */
  | { type: 'chatDrop'; id: string }
  /** Ends the answer; the messages that wait are dropped too. */
  | { type: 'chatStop' }
  | { type: 'chatNew' }

export type ToTab =
  | { type: 'welcome' }
  /** This browser is not linked: only a code is taken now. */
  | { type: 'pair' }
  | { type: 'paired'; key: string }
  | { type: 'wrongCode' }
  | { type: 'outdated'; protocol: number }
  /** `message`: the message of the chat the call is made for. */
  | { type: 'call'; id: number; name: string; args?: Record<string, unknown>; message?: string }
  /** The user stopped the answer: the call must change nothing any more. It is still answered. */
  | { type: 'cancel'; id: number }
  /** Without `chat` the bridge cannot start agents: an agent in a terminal holds it, and the service does not run. */
  | { type: 'chat'; chat: ChatView | null }
  /** One item of the conversation was added or replaced, with the status that goes with it. */
  | { type: 'chatItem'; at: number; item: ChatItem }
  | { type: 'chatState'; agent: AgentId | null; status: ChatStatus; queue: ChatView['queue'] }
