// Decides when the layers under LineTool / RangeTool can be reused
// while the cursor moves, and detects edits made without chart.update()

import type Layer from './layer'

// Bundled overlays that draw lines and shapes from their data,
// props, colors and layout only
const REUSABLE = new Set([
    'Area', 'Band', 'Candles', 'CandlesPlus', 'Cloud', 'Histogram', 'Range',
    'Sparse', 'Spline', 'Splines', 'SuperBands', 'Volume', 'VolumeDelta'
])
const TOOLS = new Set(['LineTool', 'RangeTool'])

// Copy at most 2 MB of numbers per pane
const MAX_VALUES = 1 << 18

// Number of layers below the first tool. Zero if the pane has any
// other overlay, e.g. a custom one: those panes redraw everything.
export function layersBelowTools(layers: Layer[]): number {
    let count = 0
    let tools = false
    let visible = false
    for (const layer of layers) {
        const type = (layer.ovSrc as any)?.type
        if (!layer.ovSrc) {
            if (!tools && layer.redrawOnCursor === false) count++
            continue
        }
        if (!layer.bundled || !(REUSABLE.has(type) || TOOLS.has(type))) return 0
        tools = tools || TOOLS.has(type)
        if (tools) continue
        visible = visible || layer.display
        count++
    }
    return tools && visible ? count : 0
}

// Copy everything the layers draw from. Null if it can't be compared.
export function copyInputs(layers: Layer[], props: any): unknown[] | null {
    const values: unknown[] = []
    const ok = visitInputs(layers, props, value => values.push(value) <= MAX_VALUES)
    return ok ? values : null
}

export function sameInputs(layers: Layer[], props: any, values: unknown[]): boolean {
    let i = 0
    return visitInputs(layers, props, value =>
        i < values.length && Object.is(value, values[i++])
    ) && i === values.length
}

type Visit = (value: unknown) => boolean

function visitInputs(layers: Layer[], props: any, visit: Visit): boolean {
    if (!visitValue(props.range, visit) || !visit(props.interval) ||
        !visitFields(props.colors, visit) || !visitFields(props.config, visit)) return false
    for (const { ovSrc, env } of layers) {
        if (!ovSrc) continue
        const { data, dataSubset, dataView: view, indexOffset } = ovSrc as any
        const drawn = env.$props
        if (!data || !dataSubset || !view) return false
        if (!visit(data) || !visit(dataSubset) || !visit(view) || !visit(data.length) ||
            !visit(view.i1) || !visit(view.i2) || !visit(indexOffset) ||
            !visitFields(drawn, visit)) return false
        // The first and last rows close the filled area. The average volume
        // starts before the first visible row.
        const first = Math.max(0, view.i1 - 1 - (Number(drawn.avgVolumeSMA) || 0))
        const last = Math.min(data.length - 1, view.i2 + 1)
        if (!visitValue(data[0], visit) || !visitValue(data[data.length - 1], visit)) return false
        for (let i = first; i <= last; i++) {
            if (!visitValue(data[i], visit)) return false
        }
        // Rows replaced in the data stay in the subset until the next update
        for (let i = 0; i < dataSubset.length; i++) {
            if (dataSubset[i] !== data[view.i1 + i]) return false
        }
    }
    return true
}

function visitFields(object: any, visit: Visit): boolean {
    for (const key in object) {
        if (!visit(key) || !visitValue(object[key], visit)) return false
    }
    return true
}

function visitValue(value: any, visit: Visit): boolean {
    if (Array.isArray(value)) {
        if (!visit(value.length)) return false
        for (let i = 0; i < value.length; i++) {
            if (!visitValue(value[i], visit)) return false
        }
        return true
    }
    if (typeof value === 'function' || (typeof value === 'object' && value !== null)) return false
    return visit(value)
}
