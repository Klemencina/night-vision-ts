// Text shown and accepted by the indicator settings window

import type { PropMeta } from './navy/parserInd'

const isNumeric = (text: string) => text.trim() !== '' && Number.isFinite(Number(text))
const isBoolean = (text: string) => /^\s*(true|false)\s*$/.test(text)
const isMissing = (value: unknown) => value === undefined || value === null
const kindOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

let canvas: CanvasRenderingContext2D | null | undefined

// The canvas ignores a colour it cannot draw, and keeps the previous one.
function isColor(value: unknown): boolean {
    canvas ??= document.createElement('canvas').getContext('2d')
    if (!canvas || typeof value !== 'string') return false
    const [first, second] = ['#000000', '#ffffff'].map(previous => {
        canvas!.fillStyle = previous
        canvas!.fillStyle = value
        return canvas!.fillStyle
    })
    return first === second
}

// Kinds of value the examples allow. "14" next to 14 is a number, not text.
function kindsOf(examples: unknown[]): Set<string> {
    const kinds = new Set(examples.map(kindOf))
    return new Set(examples.map(value =>
        typeof value !== 'string' ? kindOf(value) :
            kinds.has('number') && isNumeric(value) ? 'number' :
                kinds.has('boolean') && isBoolean(value) ? 'boolean' : 'string'))
}

function parseText(text: string, kinds: Set<string>): unknown {
    if (kinds.has('number') && isNumeric(text)) return Number(text)
    if (kinds.has('boolean') && isBoolean(text)) return text.trim() === 'true'
    if (kinds.has('string')) return text
}

// JSON turns NaN and Infinity into null and drops the sign of -0
function survivesJson(value: unknown): boolean {
    let survives = value !== undefined
    JSON.stringify(value, (_, item) => {
        if (typeof item === 'number' && (!Number.isFinite(item) || Object.is(item, -0))) survives = false
        return item
    })
    return survives
}

function parseJsonList(text: string): unknown[] | undefined {
    try {
        const value = JSON.parse(text)
        if (Array.isArray(value)) return value
    } catch { /* Not JSON */ }
}

function parseList(text: string, examples: unknown[]): unknown[] | undefined {
    const json = text.trim().startsWith('[')
    // Commas inside brackets belong to an item, as in rgb(1, 2, 3)
    const items = json ? parseJsonList(text) : text.split(/,(?![^(]*\))/).map(item => item.trim())
    if (!items) return
    if (!json && items.some(item => !item || /^[^(]*\)|\([^)]*$/.test(item as string))) return
    // JSON already states the types. Plain text without an example has to imply them.
    if (json && !examples.length) return items
    const kinds = examples.length ? kindsOf(examples) : new Set(['number', 'boolean', 'string'])
    const colors = examples.length > 0 && examples.every(isColor)
    const list = items.map(item => typeof item === 'string' ? parseText(item, kinds) :
        kinds.has(kindOf(item)) ? item : undefined)
    if (list.every(item => item !== undefined && (!colors || isColor(item)))) return list
}

/** Text for an input field. Lists parse back to the same value. */
export function formatProp(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value
    const json = JSON.stringify(value)
    const text = String(value)
    return Array.isArray(value) && JSON.stringify(parseList(text, value)) === json ? text : json
}

/** True when both values show the same text, so an edit had no effect. */
export function sameProp(old: unknown, value: unknown): boolean {
    return !isMissing(old) && String(formatProp(old)) === String(formatProp(value))
}

/**
 * Convert an edited field to the type of the current value and the default.
 * Returns undefined for input which does not fit. The old value stays then.
 */
export function parseProp(input: unknown, current: unknown, meta: PropMeta): unknown {
    const value = parseInput(input, current, meta)
    return survivesJson(value) ? value : undefined
}

function parseInput(input: unknown, current: unknown, { type, def }: PropMeta): unknown {
    // A declared type can be a union, such as string|boolean
    const declared = type.toLowerCase().split('|').map(name => name.trim().replace('integer', 'number'))
    // Defaults arrive as source text, which can be cut off at a comma
    if (Array.isArray(current) || type.toLowerCase() === 'array' ||
        isMissing(current) && /^\[\s*(["'`\d.\-\]]|$)/.test(String(def))) {
        const examples = Array.isArray(current) && current.length ? current : parseJsonList(String(def)) || []
        return typeof input === 'string' ? parseList(input, examples) : undefined
    }
    if (current && typeof current === 'object') return
    if (typeof input !== 'string') return input
    if (/^colou?r$/i.test(type)) return isColor(input) ? input.trim() : undefined

    const examples = [current, def].filter(value => !isMissing(value))
    // Undeclared types arrive as "string", so examples outrank a single type
    const kinds = new Set([...kindsOf(examples), ...(examples.length && declared.length < 2 ? [] : declared)])
    if (!['number', 'boolean', 'string'].some(kind => kinds.has(kind))) kinds.add('string')
    if (!input.trim() && kinds.has('number')) return
    return parseText(input, kinds)
}
