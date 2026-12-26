/**
 * The Molecule IDE transcript reader.
 *
 * @module
 */

import type {
  AgentSession,
  AgentTranscriptReader,
  TranscriptInput,
} from '@molecule/api-agent-transcript'

import { looksLikeConversation, readConversation } from './conversation.js'
import { looksLikeMarkdownExport, readMarkdownExport } from './markdown-export.js'

/**
 * Reads a Molecule IDE conversation (stored JSON or `# Molecule IDE conversation` Markdown export).
 */
export const provider: AgentTranscriptReader = {
  format: 'molecule-ide',
  label: 'Molecule IDE',
  detect(input: TranscriptInput): boolean {
    return looksLikeConversation(input.text) || looksLikeMarkdownExport(input.text)
  },
  read(input: TranscriptInput): AgentSession {
    if (looksLikeMarkdownExport(input.text)) return readMarkdownExport(input.text)
    return readConversation(input.text)
  },
}
