// provenance.ts — runs in Node at build time (a build script or a Vite plugin), never in the page.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { setProvider as setTranscriptReader } from '@molecule/api-agent-transcript'
import {
  provider as anyTranscript,
  readTranscriptFiles,
} from '@molecule/api-agent-transcript-autodetect'
import { attributeText, setProvider as setAttribution } from '@molecule/api-text-provenance'
import { provider as wordOverlap } from '@molecule/api-text-provenance-overlap'

setTranscriptReader(anyTranscript) // reads every supported harness, plus plain Markdown chats
setAttribution(wordOverlap)

// Discriminated union: every AI span carries a non-empty prompt and model.
export type ProvenanceSpan =
  { text: string; origin: 'human' } | { text: string; origin: 'ai'; prompt: string; model: string }

// What /<slug>/provenance.json holds.
export interface Provenance {
  aiShare: number // 0..1, the share of the post's words the AI wrote
  words: number
  aiWords: number
  prompts: string[] // the distinct prompts behind the ai spans, in page order
  spans: ProvenanceSpan[]
}

// Attribute one post from its parsed content blocks and its EXPLICITLY DECLARED transcript files.
// readTranscriptFiles() enforces symlink-safe realpath containment and fails loudly if any
// declared transcript file is missing or unrecognized.
export function postProvenance(
  blocks: string[],
  transcriptDir: string,
  declaredFiles: readonly string[],
): Provenance {
  const loaded = readTranscriptFiles(transcriptDir, declaredFiles)
  const result = attributeText({
    paragraphs: blocks,
    sessions: loaded.map((f) => f.session),
  })
  const spans = result.paragraphs.map((p): ProvenanceSpan => {
    const text = blocks[p.index]
    if (p.origin === 'ai') {
      // Never silently downgrade unresolved AI attribution to human: fail loudly
      // so missing prompt/model metadata in a transcript is fixed before publish.
      if (!p.prompt || !p.model) {
        throw new Error(`Unresolved AI provenance for block ${p.index}: missing prompt or model`)
      }
      return { text, origin: 'ai', prompt: p.prompt, model: p.model }
    }
    return { text, origin: 'human' }
  })
  return {
    aiShare: result.aiShare,
    words: result.words,
    aiWords: result.aiWords,
    prompts: result.prompts,
    spans,
  }
}

// Write provenance.json, creating its folder.
export function writeProvenance(outFile: string, provenance: Provenance): void {
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify(provenance, null, 2)}\n`)
}
