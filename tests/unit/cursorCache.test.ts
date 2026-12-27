import { describe, expect, it } from 'vitest'
import { copyInputs, layersBelowTools, sameInputs } from '../../src/core/cursorCache'

const grid = () => ({
    ovSrc: null,
    redrawOnCursor: false,
    display: true,
    layout: { width: 700, height: 400, xs: [[10, 1]], ys: [[20, 1]] }
})
const guides = () => ({ ovSrc: null, redrawOnCursor: true, display: true })

const PROPS: Record<string, any> = {
    Candles: {
        showVolume: true, showAvgVolume: true, avgVolumeSMA: 5,
        colorBodyUp: '#0f0', colorBodyDw: '#f00', colorWickUp: '#0f0', colorWickDw: '#f00',
        colorVolUp: '#0f07', colorVolDw: '#f007', colorAvgVol: 'rgba(1, 2, 3, 0.5)'
    },
    Spline: { dataIndex: 1, lineWidth: 1, color: '#fff' }
}

function layer(type: string, options: Record<string, unknown> = {}, rows = 60, i1 = 20, i2 = 39): any {
    const data: any[] = Array.from({ length: rows }, (_, i) => [i, 10, 12, 8, 11, 100])
    return {
        bundledType: type,
        display: true,
        redrawOnCursor: false,
        ovSrc: { type },
        env: {
            $props: { ...PROPS[type] },
            $core: {
                data,
                dataSubset: data.slice(i1, i2 + 1),
                view: { i1, i2 },
                indexOffset: 0,
                layout: {
                    A: -2, B: 500, width: 700, height: 400, spacex: 700, pxStep: 9,
                    indexBased: false, scaleSpecs: { log: false }
                }
            }
        },
        ...options
    }
}
const props = (): any => ({
    range: [20, 39],
    interval: 1,
    colors: { grid: '#222' },
    config: { CANDLEW: 0.7, VOLSCALE: 0.15 }
})
const count = (...layers: unknown[]) => layersBelowTools(layers as any).length

describe('layersBelowTools', () => {
    it('takes the bundled layers below the first tool', () => {
        expect(count(grid(), layer('Spline'), layer('Candles'), layer('LineTool'), guides())).toBe(3)
        expect(count(grid(), layer('Candles'), layer('LineTool'), layer('Spline'))).toBe(2)
    })
    it('stops at the first layer that follows the cursor', () => {
        expect(count(grid(), layer('Candles'), guides(), layer('Spline'), layer('LineTool'))).toBe(2)
        expect(count(guides(), layer('Candles'), layer('LineTool'))).toBe(0)
    })
    it('keeps the original path for every other pane', () => {
        const tool = layer('LineTool')
        expect(count(grid(), layer('Candles'))).toBe(0)
        expect(count(grid(), tool, layer('Candles'))).toBe(0)
        expect(count(grid(), layer('Candles', { display: false }), tool)).toBe(0)
        expect(count(grid(), layer('Candles', { bundledType: '' }), tool)).toBe(0)
        expect(count(grid(), layer('Candles'), tool, layer('Mine', { bundledType: '' }))).toBe(0)
        for (const type of ['Trades', 'AppleArea', 'Splines', 'Volume', 'Band']) {
            expect(count(grid(), layer(type), layer('Candles'), tool)).toBe(0)
        }
    })
})

describe('copied inputs', () => {
    const core = (l: any) => l.env.$core
    const edits: Record<string, (l: any, p: any, g: any) => void> = {
        cell: l => { core(l).data[30][4] = 9 },
        'time before the view': l => { core(l).data[19][0] = 9 },
        'volume in the average': l => { core(l).data[15][5] = 9 },
        'replaced row': l => { core(l).data[30] = [...core(l).data[30]] },
        'removed row': l => { core(l).data.splice(5, 1) },
        'shorter subset': l => { core(l).dataSubset.length = 0 },
        'hole in the subset': l => { delete core(l).dataSubset[3] },
        view: l => { core(l).view.i2-- },
        offset: l => { core(l).indexOffset = 3 },
        scale: l => { core(l).layout.B += 50 },
        'log scale': l => { core(l).layout.scaleSpecs.log = true },
        prop: l => { l.env.$props.colorBodyUp = '#000' },
        'volume height': (_, p) => { p.config.VOLSCALE = 0.5 },
        range: (_, p) => { p.range[0] = 21 },
        'grid color': (_, p) => { p.colors.grid = '#333' },
        'grid line': (_, __, g) => { g.layout.ys[0][0]++ }
    }
    for (const [name, edit] of Object.entries(edits)) {
        it(`detects an edit in place: ${name}`, () => {
            const [l, p, g] = [layer('Candles'), props(), grid()]
            const layers = [g, l] as any
            const values = copyInputs(layers, p)!
            expect(sameInputs(layers, p, values)).toBe(true)
            edit(l, p, g)
            expect(sameInputs(layers, p, values)).toBe(false)
        })
    }
    it('treats NaN as unchanged', () => {
        const l = layer('Spline')
        core(l).data[30][1] = NaN
        expect(sameInputs([l], props(), copyInputs([l], props())!)).toBe(true)
    })
    it('never reads columns that are not drawn', () => {
        const l = layer('Candles')
        const loop: any[] = []
        loop.push(loop)
        core(l).data[30].push(loop)
        Object.defineProperty(core(l).data[31], 6, { get() { throw new Error('unused') } })
        const values = copyInputs([l], props())!
        expect(sameInputs([l], props(), values)).toBe(true)
    })

    const rejected: Record<string, (l: any) => void> = {
        currentColor: l => { l.env.$props.color = 'currentColor' },
        'var()': l => { l.env.$props.color = 'rgb(var(--red), 0, 0)' },
        gradient: l => { l.env.$props.color = {} },
        'nested cell': l => { core(l).data[30][1] = { price: 1 } },
        'throwing cell': l => {
            Object.defineProperty(core(l).data[30], 1, { get() { throw new Error('cell') } })
        },
        'missing row': l => { delete core(l).data[30] },
        'missing view': l => { core(l).view = undefined }
    }
    for (const [name, edit] of Object.entries(rejected)) {
        it(`draws everything without throwing: ${name}`, () => {
            const l = layer('Spline')
            const values = copyInputs([l], props())!
            edit(l)
            expect(copyInputs([l], props())).toBeNull()
            expect(sameInputs([l], props(), values)).toBe(false)
        })
    }
    it('rejects an average over a fractional number of rows', () => {
        const l = layer('Candles')
        l.env.$props.avgVolumeSMA = 2.5
        expect(copyInputs([l], props())).toBeNull()
    })
    it('copies candles and 16 lines but rejects a longer view before reading it', () => {
        const lines = (n: number) => [
            layer('Candles', {}, 5003, 0, 5002),
            ...Array.from({ length: n }, () => layer('Spline', {}, 5003, 0, 5002))
        ]
        expect(copyInputs(lines(16), props())).not.toBeNull()
        const long = lines(40)
        let reads = 0
        for (const l of long) {
            core(l).data = new Proxy(core(l).data, {
                get(rows, key, self) {
                    reads++
                    return Reflect.get(rows, key, self)
                }
            })
        }
        expect(copyInputs(long, props())).toBeNull()
        expect(reads).toBe(0)
    })
})
