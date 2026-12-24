import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Step {
  text: string
  doc: string | null
  table: string[][] | null
}
export interface Scenario {
  feature: string
  name: string
  steps: Step[]
}

/** Reads the subset of Gherkin the TCK uses. Outlines become one scenario per example. */
export function parseFeature(text: string): Scenario[] {
  const lines = text.split('\n')
  const out: Scenario[] = []
  let feature = ''
  let background: Step[] = []
  let current: { name: string; steps: Step[]; examples: string[][][] } | null = null
  let target: Step[] = background
  let table: string[][] | null = null
  const flush = (): void => {
    if (!current) return
    if (current.examples.length === 0) out.push({ feature, name: current.name, steps: [...background, ...current.steps] })
    let n = 0
    for (const [head, ...rows] of current.examples) {
      for (const row of rows) {
        const fill = (s: string): string => head!.reduce((t, h, i) => t.replaceAll(`<${h}>`, row[i]!), s)
        const steps = [...background, ...current.steps].map((s) => ({ text: fill(s.text), doc: s.doc === null ? null : fill(s.doc), table: s.table?.map((r) => r.map(fill)) ?? null }))
        out.push({ feature, name: `${fill(current.name)} (example ${++n})`, steps })
      }
    }
    current = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('@')) continue
    if (line.startsWith('|')) {
      table?.push(cells(line))
      continue
    }
    if (line === '"""') {
      const indent = lines[i]!.indexOf('"')
      const doc: string[] = []
      for (i++; lines[i]!.trim() !== '"""'; i++) doc.push(lines[i]!.slice(0, indent).trim() === '' ? lines[i]!.slice(indent) : lines[i]!)
      target.at(-1)!.doc = doc.join('\n')
      continue
    }
    table = null
    if (line.startsWith('Feature:')) feature = line.slice(8).trim()
    else if (line.startsWith('Background:')) target = background = []
    else if (/^Scenario( Outline)?:/.test(line)) {
      flush()
      current = { name: line.slice(line.indexOf(':') + 1).trim(), steps: [], examples: [] }
      target = current.steps
    } else if (line.startsWith('Examples:')) {
      table = []
      current!.examples.push(table)
    } else {
      const m = /^(Given|When|Then|And|But) (.*)$/.exec(line)
      if (!m) throw new Error(`Cannot read this line of a feature file: ${line}`)
      const step: Step = { text: m[2]!, doc: null, table: null }
      target.push(step)
      table = step.table = []
    }
  }
  flush()
  return out
}
function cells(line: string): string[] {
  const out: string[] = []
  let cell = ''
  for (let i = 1; i < line.length; i++) {
    const c = line[i]!
    if (c === '\\' && i + 1 < line.length) {
      const next = line[++i]!
      cell += next === '|' ? '|' : next === '\\' ? '\\' : next === 'n' ? '\n' : `\\${next}`
    } else if (c === '|') {
      out.push(cell.trim())
      cell = ''
    } else cell += c
  }
  return out
}

export function featureFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.feature')).sort().map((f) => join(dir, f))
}
export const readFeature = (path: string): Scenario[] => parseFeature(readFileSync(path, 'utf8'))
