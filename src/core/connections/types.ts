/**
 * Connected apps: outside tool servers on this Mac that an app connected to
 * Bakin by writing `<home>/connections/mcp.json`. Bakin only reads that
 * folder (it tightens the file's permissions, nothing else), because the app
 * that wrote it compares the file with what it left when it disconnects.
 */
import type { z } from 'zod'

/** One usable entry of the connections file. The token never leaves this object. */
export interface ConnectionEntry {
  name: string
  url: string
  token: string
  /** Absolute path of the app to open when nothing answers, if the file names one. */
  app?: string
}

export interface UnusableConnection {
  name: string
  reason: string
}

export type ConnectionState = 'connected' | 'not_answering' | 'refused' | 'unusable'

/** A tool a connected app offers, as Bakin offers it to agents. */
export interface ConnectionTool {
  /** `mcp__<connection>__<tool>` — the name agents see. */
  name: string
  /** The tool's name on its own server. */
  remoteName: string
  description: string
  /** The server's JSON Schema for the tool's inputs, kept so the list survives a restart. */
  inputSchema: Record<string, unknown>
}

export interface LeftOutTool {
  name: string
  reason: string
}

export interface ConnectionListing {
  tools: ConnectionTool[]
  leftOut: LeftOutTool[]
}

export interface ConnectionReport {
  name: string
  /** Absent for a connection whose address could not be read. */
  url?: string
  state: ConnectionState
  /** The server's own words when it refused; the reason when unusable. */
  message?: string
  tools: ConnectionTool[]
  leftOut: LeftOutTool[]
}

export type ConnectionFailureKind = 'not_answering' | 'refused' | 'failed'

/**
 * Why a request to a connected app did not produce an answer.
 * `not_answering` means nothing was listening, so nothing was sent.
 */
export class ConnectionError extends Error {
  readonly kind: ConnectionFailureKind
  constructor(kind: ConnectionFailureKind, message: string) {
    super(message)
    this.name = 'ConnectionError'
    this.kind = kind
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type ToolInputShape = z.ZodRawShape

/** What went wrong, as text, for a log line or a reason shown to someone. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
