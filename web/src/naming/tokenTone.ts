import type { NamingBlock } from '../namingRules'

const tones = ['item', 'user', 'biz', 'date', 'seq'] as const
type Tone = typeof tones[number]

// Use rule order, independent of the input value, preview separators or focus.
export function blockTone(block: NamingBlock, blocks: readonly NamingBlock[]): Tone {
  switch (block.kind) {
    case 'date': return 'date'
    case 'seq': return 'seq'
    case 'fixed': return 'biz'
    case 'creator':
    case 'original': return 'user'
    case 'field': {
      if (block.id === 'product') return 'item'
      if (block.id === 'id') return 'user'
      const fields = blocks.filter(b => b.kind === 'field')
      const available = tones.filter(tone =>
        !(tone === 'item' && fields.some(b => b.id === 'product')) &&
        !(tone === 'user' && fields.some(b => b.id === 'id')))
      const index = fields.filter(b => b.id !== 'product' && b.id !== 'id').findIndex(b => b.id === block.id)
      return available[index % available.length] ?? 'item'
    }
  }
}
