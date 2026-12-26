import { describe, expect, it } from 'vitest'
import { copyInputs, layersBelowTools, sameInputs } from '../../src/core/cursorCache'

const grid = () => ({ ovSrc: null, redrawOnCursor: false, display: true })
const guides = () => ({ ovSrc: null, redrawOnCursor: true, display: true })

function layer(type: string, options: Record<string, unknown> = {}) {
    const data = Array.from({ length: 60 }, (_, i) => [i, 10, 12, 8, 11, 100])
    const view = { i1: 20, i2: 39 }
    return {
        bundled: true,
        display: true,
        redrawOnCursor: false,
        ovSrc: { type, data, dataView: view, dataSubset: data.slice(20, 40), indexOffset: 0 },
        env: { $props: { color: '#fff', widths: [1, 2] } },
        ...options
    }
}
const props = () => ({
    range: [20, 39],
    interval: 1,
    colors: { candleUp: '#0f0', tbBack: undefined },
    config: { VOLSCALE: 0.15 }
})
const count = (...layers: unknown[]) => layersBelowTools(layers as any)

describe('layersBelowTools', () => {
    it('counts the bundled layers below the first tool', () => {
        expect(count(grid(), layer('Spline'), layer('Candles'), layer('LineTool'), guides())).toBe(3)
        expect(count(grid(), layer('Candles'), layer('LineTool'), layer('Spline'))).toBe(2)
    })
    it('keeps the original path for every other pane', () => {
        const tool = layer('LineTool')
        expect(count(grid(), layer('Candles'))).toBe(0)
        expect(count(grid(), tool, layer('Candles'))).toBe(0)
        expect(count(grid(), layer('Candles', { display: false }), tool)).toBe(0)
        expect(count(grid(), layer('Candles', { bundled: false }), tool)).toBe(0)
        expect(count(grid(), layer('Candles'), tool, layer('Mine', { bundled: false }))).toBe(0)
        // Text can change when a font loads, and AppleArea follows the cursor.
        for (const type of ['Trades', 'ArrowTrades', 'PriceLabels', 'AppleArea']) {
            expect(count(grid(), layer(type), layer('Candles'), tool)).toBe(0)
        }
    })
})

describe('copied inputs', () => {
    const edits: Record<string, (l: any, p: any) => void> = {
        cell: l => { l.ovSrc.data[30][4] = 9 },
        'neighbor of the view': l => { l.ovSrc.data[19][4] = 9 },
        'last row': l => { l.ovSrc.data[59][0] = 99 },
        'first row': l => { l.ovSrc.data[0][0] = -1 },
        'replaced row': l => { l.ovSrc.data[30] = [...l.ovSrc.data[30]] },
        'new row': l => { l.ovSrc.data.push([60, 1, 1, 1, 1, 1]) },
        'removed row': l => { l.ovSrc.data.splice(5, 1) },
        'replaced data': l => { l.ovSrc.data = l.ovSrc.data.slice() },
        'longer row': l => { l.ovSrc.data[30].push('#f00') },
        view: l => { l.ovSrc.dataView.i2-- },
        offset: l => { l.ovSrc.indexOffset = 3 },
        prop: l => { l.env.$props.color = '#000' },
        'array prop': l => { l.env.$props.widths[1] = 5 },
        'new prop': l => { l.env.$props.extra = 1 },
        color: (_, p) => { p.colors.candleUp = '#00f' },
        config: (_, p) => { p.config.VOLSCALE = 0.5 },
        range: (_, p) => { p.range[0] = 21 }
    }
    for (const [name, edit] of Object.entries(edits)) {
        it(`detects an edit in place: ${name}`, () => {
            const l = layer('Candles')
            const p = props()
            const layers = [grid(), l] as any
            const values = copyInputs(layers, p)!
            expect(sameInputs(layers, p, values)).toBe(true)
            edit(l, p)
            expect(sameInputs(layers, p, values)).toBe(false)
        })
    }
    it('includes the rows of the average volume before the view', () => {
        const l = layer('Candles') as any
        l.env.$props.avgVolumeSMA = 10
        const values = copyInputs([l], props())!
        l.ovSrc.data[11][5] = 7
        expect(sameInputs([l], props(), values)).toBe(false)
    })
    it('treats NaN as unchanged', () => {
        const l = layer('Spline') as any
        l.ovSrc.data[30][4] = NaN
        const p = props()
        expect(sameInputs([l], p, copyInputs([l], p)!)).toBe(true)
    })
    it('gives up on objects, functions and very long views', () => {
        const nested = layer('Spline') as any
        nested.ovSrc.data[30][1] = { price: 1 }
        expect(copyInputs([nested], props())).toBeNull()
        const callback = layer('Spline') as any
        callback.env.$props.color = () => '#fff'
        expect(copyInputs([callback], props())).toBeNull()
        const long = layer('Spline') as any
        long.ovSrc.data = Array.from({ length: 50000 }, (_, i) => [i, 1, 1, 1, 1, 1])
        long.ovSrc.dataSubset = long.ovSrc.data.slice()
        long.ovSrc.dataView = { i1: 0, i2: 49999 }
        expect(copyInputs([long], props())).toBeNull()
    })
})
