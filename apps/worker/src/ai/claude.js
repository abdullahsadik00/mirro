// Claude-backed implementations of the facilitator features. Each call uses structured outputs
// (a Zod schema) so the worker always gets machine-usable JSON back, which it then lays out
// deterministically on the canvas.
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'

const ClusterSchema = z.object({
  clusters: z.array(z.object({
    label: z.string().describe('Short theme name, 1-4 words'),
    noteIds: z.array(z.string())
  }))
})
const DiagramSchema = z.object({
  title: z.string(),
  nodes: z.array(z.object({ id: z.string(), label: z.string(), kind: z.string().describe('client|service|database|cache|queue|network|external|storage') })),
  edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string() }))
})
const SummarySchema = z.object({
  summary: z.string().describe('3-6 sentence summary of the board'),
  themes: z.array(z.string()),
  actionItems: z.array(z.object({ text: z.string(), owner: z.string().describe('Owner if stated on the board, else empty string') }))
})
const CritiqueSchema = z.object({
  comments: z.array(z.object({ objectId: z.string(), comment: z.string() }))
})

export function createClaude ({ model = 'claude-opus-5-5' } = {}) {
  const client = new Anthropic()

  async function ask (system, user, schema, effort = 'low') {
    const response = await client.beta.messages.parse({
      model,
      max_tokens: 16000,
      // Opus 5.5 can occasionally decline; route to the server-side fallback model instead of failing the job.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort, format: betaZodOutputFormat(schema) },
      system,
      messages: [{ role: 'user', content: user }]
    })
    if (response.stop_reason === 'refusal') throw new Error(`Claude declined (${response.stop_details?.category ?? 'unspecified'})`)
    if (!response.parsed_output) throw new Error(`Claude returned no structured output (stop_reason=${response.stop_reason})`)
    return response.parsed_output
  }

  return {
    async cluster (notes) {
      return ask(
        'You are a workshop facilitator. Group sticky notes from a team whiteboard into coherent themes. ' +
        'Use 2-7 themes, every note in exactly one theme, labels of 1-4 words in the notes\' language. Use only the given note ids.',
        `Sticky notes (JSON):\n${JSON.stringify(notes.map(n => ({ id: n.id, text: n.text })))}`,
        ClusterSchema
      )
    },
    async diagram (prompt) {
      return ask(
        'You turn a request into a clear diagram for a whiteboard: a directed graph of 4-16 nodes with short labels ' +
        '(use "\\n" to add a one-line detail) and labelled edges where useful. Node ids are short slugs. ' +
        'For architecture requests, include clients, edge/network, services, data stores, caches, queues as appropriate.',
        prompt,
        DiagramSchema,
        'medium'
      )
    },
    async summarize (objects) {
      return ask(
        'You summarise a team whiteboard (retro, brainstorm or design session) for people who missed it. ' +
        'Be concrete, cite what is on the board, and extract up to 9 actionable action items (imperative, < 15 words).',
        `Board objects (JSON, frames group the objects inside them):\n${JSON.stringify(objects.map(o => ({ id: o.id, type: o.type, text: o.text, parent: o.parent, from: o.from, to: o.to })))}`,
        SummarySchema
      )
    },
    async critique (objects) {
      return ask(
        'You are a senior engineer reviewing a system design drawn on a whiteboard. Leave 3-8 specific, constructive review ' +
        'comments, each attached to the most relevant object id (only ids from the input). Focus on scalability, reliability, ' +
        'data consistency, security and operability. Keep each comment under 40 words.',
        `Diagram objects (JSON; connectors link from -> to):\n${JSON.stringify(objects.map(o => ({ id: o.id, type: o.type, text: o.text, from: o.from, to: o.to })))}`,
        CritiqueSchema,
        'medium'
      )
    }
  }
}
