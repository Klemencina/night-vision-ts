// Text shown and accepted by the indicator settings window

import type { PropMeta } from './navy/parserInd'

const isNumeric = (value: string) => value.trim() !== '' && Number.isFinite(Number(value))
const isBoolean = (value: string) => value.trim() === 'true' || value.trim() === 'false'
const isColor = (value: unknown) => typeof value === 'string' && CSS.supports('color', value.trim())

// Kinds of value a prop accepts. "14" next to 14 is a number, not text.
function kindsOf(samples: unknown[]): Set<string> {
    const known = samples.filter(value => value !== undefined && value !== null)
    const types = new Set(known.map(value => typeof value))
    return new Set(known.map(value => {
        if (typeof value === 'string') {
            if (types.has('number') && isNumeric(value)) return 'number'
            if (types.has('boolean') && isBoolean(value)) return 'boolean'
        }
        return Array.isArray(value) ? 'array' : typeof value
    }))
}

function parseScalar(text: string, kinds: Set<string>): unknown {
    if (kinds.has('number') && isNumeric(text)) return Number(text)
    if (kinds.has('boolean') && isBoolean(text)) return text.trim() === 'true'
    return kinds.has('string') ? text : undefined
}

// Split at commas outside brackets, so rgb(1, 2, 3) stays one item
function splitList(text: string): string[] | undefined {
    const items = ['']
    let depth = 0
    for (const char of text) {
        if (char === '(') depth++
        if (char === ')' && --depth < 0) return
        if (char === ',' && !depth) items.push('')
        else items[items.length - 1] += char
    }
    return depth ? undefined : items.map(item => item.trim())
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text)
    } catch {
        return undefined
    }
}

function parseList(text: string, samples: unknown[]): unknown[] | undefined {
    const input = text.trim()
    const items = input.startsWith('[') ? parseJson(input) : splitList(input)
    if (!Array.isArray(items)) return
    // Without an example item, take the type from the text
    const kinds = samples.length ? kindsOf(samples) : new Set(['number', 'boolean', 'string'])
    const colors = samples.length > 0 && samples.every(item => /^\s*(#|rgb|hsl)/i.test(String(item)) && isColor(item))
    const list = items.map(item => {
        if (typeof item !== 'string') return [...kindsOf([item])].every(kind => kinds.has(kind)) ? item : undefined
        return item.trim() && (!colors || isColor(item)) ? parseScalar(item, kinds) : undefined
    })
    return list.some(item => item === undefined || item === null) ? undefined : list
}

/** Text for an input field. Lists parse back to the same value. */
export function formatProp(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value
    const json = JSON.stringify(value)
    if (Array.isArray(value)) {
        const text = value.join(',')
        if (JSON.stringify(parseList(text, value)) === json) return text
    }
    return json
}

/**
 * Convert an edited field to the type of the current value and the default.
 * Returns undefined for input which does not fit. The old value stays then.
 */
export function parseProp(input: unknown, current: unknown, meta: PropMeta): unknown {
    if (typeof input === 'number' && !Number.isFinite(input)) return
    const def = meta.def
    if (current && typeof current === 'object' && !Array.isArray(current)) return
    // Defaults arrive as source text, which can be cut off at a comma
    if (Array.isArray(current) || meta.type.toLowerCase() === 'array' ||
        (current === undefined || current === null) && /^\[\s*(["'`\d.\-\]]|$)/.test(String(def))) {
        const list = Array.isArray(current) ? current : parseJson(String(def))
        return typeof input === 'string' ? parseList(input, Array.isArray(list) ? list : []) : undefined
    }
    if (typeof input !== 'string') return input
    if (/^colou?r$/i.test(meta.type)) {
        return isColor(input) || !isColor(current ?? def) ? input.trim() : undefined
    }
    const kinds = kindsOf([current, def])
    // Undeclared types arrive as "string", so only a union permits text explicitly
    if (!kinds.size || /string/.test(meta.type) && meta.type.includes('|')) kinds.add('string')
    if (!input.trim() && kinds.has('number')) return
    return parseScalar(input, kinds)
}
