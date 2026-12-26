// Finds the layers under LineTool / RangeTool that can be reused while the
// cursor moves. Everything unusual makes the renderer draw all layers again.

import type Layer from './layer'

// Props read by draw()
const READS: Record<string, string[]> = {
    Candles: ['showVolume', 'showAvgVolume', 'avgVolumeSMA', 'colorBodyUp', 'colorBodyDw',
        'colorWickUp', 'colorWickDw', 'colorVolUp', 'colorVolDw', 'colorAvgVol'],
    Spline: ['dataIndex', 'lineWidth', 'color']
}
const LAYOUT = ['A', 'B', 'width', 'height', 'spacex', 'pxStep', 'indexBased']
// Names and functions such as currentColor or var() can change with the page.
const FIXED_COLOR = /^(#[\da-f]{3,8}|(rgb|hsl)a?\([\d\s.,%/]+\))$/i
const MAX_VALUES = 1 << 18 // 2 MB

type Visit = (value: unknown) => boolean

const typeOf = (layer: Layer): string => (layer.ovSrc as any)?.type
const isTool = (layer: Layer): boolean => ['LineTool', 'RangeTool'].includes(typeOf(layer))

export function layersBelowTools(layers: Layer[]): Layer[] {
    const known = (layer: Layer): boolean =>
        !layer.ovSrc || (layer.bundled && (isTool(layer) || typeOf(layer) in READS))
    if (!layers.some(isTool) || !layers.every(known)) return []
    const end = layers.findIndex(layer => layer.redrawOnCursor !== false || isTool(layer))
    const below = layers.slice(0, end)
    return below.some(layer => layer.ovSrc && layer.display) ? below : []
}

// Copy the values the layers draw from. Null if they can't be compared.
export function copyInputs(layers: Layer[], props: any): unknown[] | null {
    const values: unknown[] = []
    return visitInputs(layers, props, value => values.push(value) > 0) ? values : null
}

export function sameInputs(layers: Layer[], props: any, values: unknown[]): boolean {
    let i = 0
    return visitInputs(layers, props, value => Object.is(value, values[i++])) && i === values.length
}

function visitInputs(layers: Layer[], props: any, visit: Visit): boolean {
    const plain: Visit = value =>
        (value === null || (typeof value !== 'object' && typeof value !== 'function')) && visit(value)
    const color: Visit = value => FIXED_COLOR.test(value as string) && plain(value)
    try {
        const overlays = layers.filter(layer => layer.ovSrc).map(layer => {
            const { $core, $props } = layer.env
            const candles = typeOf(layer) === 'Candles'
            const columns: number[] = candles ? [0, 1, 2, 3, 4, 5] : [0, $props.dataIndex]
            // The first bar looks for a gap before it, the average for its whole length.
            const back = candles ? Math.max(1, $props.avgVolumeSMA) : 0
            const start = Math.max(0, $core.view.i1 - back)
            return { $core, $props, candles, columns, start, names: READS[typeOf(layer)] }
        })
        const size = overlays.reduce((sum, { $core, columns, start }) =>
            sum + ($core.view.i2 - start + 1) * columns.length, 0)
        const { range, interval, config, colors } = props
        if (!(size <= MAX_VALUES) || !color(colors.grid) ||
            ![range[0], range[1], interval, config.CANDLEW, config.VOLSCALE].every(plain)) return false
        for (const { ovSrc, layout } of layers as any[]) {
            if (!ovSrc && ![layout.width, layout.height, layout.xs.length, layout.ys.length,
                ...[...layout.xs, ...layout.ys].map(line => line[0])].every(plain)) return false
        }
        for (const { $core, $props, candles, columns, start, names } of overlays) {
            const { data, dataSubset, view: { i1, i2 }, layout, indexOffset } = $core
            if (![i1, i2, start].every(Number.isInteger) ||
                ![i1, i2, indexOffset, layout.scaleSpecs.log].every(plain) ||
                !LAYOUT.every(key => plain(layout[key])) ||
                !names.every(key => (/color/.test(key) ? color : plain)($props[key]))) return false
            // The highest visible volume comes from the subset.
            if (candles && (!plain(data[0].length > 5) || !plain(dataSubset[0].length > 5) ||
                dataSubset.length !== i2 - i1 + 1 ||
                dataSubset.findIndex((row: unknown, i: number) => row !== data[i1 + i]) >= 0)) return false
            for (let i = start; i <= i2; i++) {
                for (const column of columns) if (!plain(data[i][column])) return false
            }
        }
        return true
    } catch {
        return false
    }
}
