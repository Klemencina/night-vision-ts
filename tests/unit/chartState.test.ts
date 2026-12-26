import { describe, expect, it, vi } from 'vitest'
import { captureChartState, copyChartState, restoreChartData } from '../../src/core/chartState'
import type { Data } from '../../src/core/dataHub'

function fixture() {
    const rows = [[60000, 1, 2, 0, 1, 5], [120000, 1, 3, 0, 2, 7]]
    const data: Data = { indexBased: true, panes: [{
        uuid: 'pane', settings: { height: 2, scaleSideIdxs: [undefined, 'A'] },
        overlays: [
            { uuid: 'candles', type: 'Candles', main: true, data: rows, dataSubset: rows,
                dataExt: { lines: [{ uuid: 'line', p1: [60000, 1], p2: [120000, 2] }] } },
            { uuid: 'derived', type: 'Spline', prod: 'sma', data: [[60000, NaN]] }
        ],
        scripts: [{ uuid: 'sma', type: 'SMA', props: { length: 5 }, settings: { indicatorProps: { length: 5 } } }]
    }] }
    const appearance = { colors: { back: '#101010' }, config: { LEGEND_COLLAPSED: true }, timezone: 2, showLogo: false }
    const snapshot = (includeData = false) => captureChartState(data, appearance, [0, 8],
        [{ A: { auto: false, range: [10, -2], gridId: 0, scaleId: 'A' } }], includeData)
    return { data, rows, snapshot }
}

describe('chart state format', () => {
    it('exports detached JSON state without runtime objects or market data by default', () => {
        const { data, rows, snapshot } = fixture()
        const state = snapshot()
        expect(state.version).toBe(1)
        expect(state.panes[0].overlays).toHaveLength(1)
        expect(state.panes[0].overlays[0].data).toBeUndefined()
        expect(state.panes[0].overlays[0]).not.toHaveProperty('dataSubset')
        expect(state.panes[0].settings.scaleSideIdxs).toEqual([null, 'A'])
        expect(state.panes[0].scales).toEqual({ A: { auto: false, range: [10, -2] } })
        expect(copyChartState(JSON.parse(JSON.stringify(state)))).toEqual(state)
        state.panes[0].scripts[0].props!.length = 100
        expect(data.panes![0].scripts![0].props!.length).toBe(5)
        const included = snapshot(true)
        expect(included.panes[0].overlays[0].data).toEqual(rows)
        expect(included.panes[0].overlays[0].data).not.toBe(rows)
    })

    it('retains omitted source data by UUID or main-series role and uses explicitly saved data', () => {
        const { data, rows, snapshot } = fixture()
        expect(restoreChartData(snapshot(), data).panes![0].overlays![0].data).toBe(rows)
        const other: Data = { panes: [{ overlays: [{ uuid: 'other', type: 'Candles', main: true, data: rows }] }] }
        expect(restoreChartData(snapshot(), other).panes![0].overlays![0].data).toBe(rows)
        const full = snapshot(true)
        full.panes[0].overlays[0].data = []
        expect(restoreChartData(full, data).panes![0].overlays![0].data).toEqual([])
        expect(restoreChartData(snapshot(), {}).panes![0].overlays![0].data).toEqual([])
    })

    it.each([
        ['version', (state: any) => { state.version = 2 }],
        ['range', (state: any) => { state.range = [4, 4] }],
        ['duplicate UUID', (state: any) => { state.panes[0].scripts[0].uuid = 'candles' }],
        ['manual scale', (state: any) => { state.panes[0].scales.A.range = [-2, 10] }],
        ['price data', (state: any) => { state.panes[0].overlays[0].data = [[0, 1, 0, 0, 2]] }],
        ['boolean', (state: any) => { state.indexBased = 'true' }],
        ['container identity', (state: any) => { state.appearance.id = 'other-chart' }],
        ['unknown data source', (state: any) => { state.panes[0].overlays[0].dataSource = 'missing' }],
        ['cyclic data source', (state: any) => { state.panes[0].overlays[0].dataSource = 'candles' }]
    ])('rejects invalid %s before restoration', (_label, mutate) => {
        const state = fixture().snapshot()
        mutate(state)
        expect(() => copyChartState(state)).toThrow()
    })

    it('rejects values that JSON would silently lose or change', () => {
        const state = fixture().snapshot()
        state.panes[0].overlays[0].props = { formatter: () => 'x' }
        expect(() => copyChartState(state)).toThrow('JSON values')
        state.panes[0].overlays[0].props = { price: Infinity }
        expect(() => copyChartState(state)).toThrow('JSON values')
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        state.panes[0].overlays[0].props = cyclic
        expect(() => copyChartState(state)).toThrow('cycle')
    })

    it('skips structuredClone only for detached candle data', () => {
        const { snapshot } = fixture()
        const clone = vi.spyOn(globalThis, 'structuredClone')
        try {
            restoreChartData(copyChartState(snapshot(true)), {})
            for (const [value] of clone.mock.calls) {
                expect((value as { data?: unknown[] }).data?.length ?? 0).toBe(0)
                expect(Array.isArray(value)).toBe(false)
            }
        } finally { clone.mockRestore() }
    })

    it('detaches nested values, preserves holes as null and allows repeated references', () => {
        const { data, snapshot, rows } = fixture()
        const label = { text: 'buy', prices: [1, 2] }
        const trade = [1, 'buy', undefined, label, label]
        delete trade[1]
        data.panes![0].overlays!.push({ uuid: 'trades', type: 'Trades', data: [trade], dataExt: { label } })
        const saved = snapshot(true)
        const [candles, trades] = saved.panes[0].overlays
        expect(trades.data![0]).toEqual([1, null, null, label, label])
        expect(trades.data![0][3]).not.toBe(trades.data![0][4])
        const restored = restoreChartData(copyChartState(saved), {}).panes![0].overlays!
        label.prices[0] = 9
        expect(trades.dataExt.label).toEqual({ text: 'buy', prices: [1, 2] })
        const savedLabel = trades.data![0][3] as typeof label
        savedLabel.prices[0] = 8
        Object.assign(candles.data![0], { 1: 2 })
        expect(rows[0][1]).toBe(1)
        expect(restored[0].data![0][1]).toBe(1)
        expect(restored[1].data![0][3].prices[0]).toBe(1)
    })

    it('reports JSON errors before timestamp errors and timestamp errors before candle errors', () => {
        const state = fixture().snapshot()
        const overlay = state.panes[0].overlays[0]
        const row: [number, ...unknown[]] = [1, 1, 2, 0, 1, Infinity]
        overlay.data = [[1], row]
        const copy = () => copyChartState(state)
        expect(copy).toThrow('state.panes[0].overlays[0].data[1][5] must contain JSON values')
        row[5] = row
        expect(copy).toThrow('state.panes[0].overlays[0].data[1][5] contains a cycle')
        row[5] = new Date()
        expect(copy).toThrow('must be a plain object')
        delete row[5]
        expect(copy).toThrow('Overlay timestamps must be strictly increasing')
        overlay.data = [row]
        expect(copy).toThrow('Candle values must be finite numbers')
        row.push(1)
        expect(copy).toThrow('A candle must contain')
        overlay.type = 'PriceLabels'
        expect(copy().panes[0].overlays[0].data).toEqual([[1, 1, 2, 0, 1, null, 1]])
    })

    it('reads mixed rows once and follows changes to their length and iterator', () => {
        const state = fixture().snapshot()
        const overlay = state.panes[0].overlays[0]
        overlay.type = 'Trades'
        const shorter: [number, ...unknown[]] = [1, 'buy', 2, 3, 4, 5]
        const read = vi.fn(() => {
            shorter.length = 1
            return 'sell'
        })
        Object.defineProperty(shorter, 1, { get: read })
        const longer: [number, ...unknown[]] = [2, 'buy', 2, 3, 4]
        Object.defineProperty(longer, 1, { get() { longer.push(5); return 'buy' } })
        const custom = Object.assign([3, 0, 0, 0, 0] as [number, ...unknown[]], {
            *[Symbol.iterator]() { yield 3; yield 'custom' }
        })
        overlay.data = [shorter, longer, custom, [4, undefined], [5], [6, 0]]
        expect(copyChartState(state).panes[0].overlays[0].data).toEqual([
            [1, 'sell'], [2, 'buy', 2, 3, 4, 5], [3, 'custom'], [4, null], [5], [6, 0]
        ])
        expect(read).toHaveBeenCalledOnce()
    })

    it.each(['series', 'row'])('preserves clone errors for a retained proxy %s', target => {
        const { snapshot, data, rows } = fixture()
        if (target === 'series') data.panes![0].overlays![0].data = new Proxy(rows, {})
        else rows[0] = new Proxy(rows[0], {})
        const saved = snapshot(true)
        expect(saved.panes[0].overlays[0].data).toEqual(rows)
        expect(() => restoreChartData(snapshot(), data)).toThrow(expect.objectContaining({ name: 'DataCloneError' }))
    })

    it('reads a custom iterator getter once and handles array-like rows', () => {
        const { snapshot, rows } = fixture()
        const get = vi.fn(() => function* () { yield* [60000, 1, 2, 0, 1] })
        Object.defineProperty(rows[0], Symbol.iterator, { get })
        Object.defineProperty(rows[1], Symbol.iterator, { value: null })
        expect(snapshot(true).panes[0].overlays[0].data).toEqual([
            [60000, 1, 2, 0, 1], [120000, 1, 3, 0, 2, 7]
        ])
        expect(get).toHaveBeenCalledOnce()
    })

    it('validates retained and shared rows against the receiving overlay', () => {
        const { snapshot, data, rows } = fixture()
        const state = snapshot()
        Object.assign(rows[0], { extra: () => 1 })
        expect(() => restoreChartData(state, data)).toThrow()
        state.panes[0].overlays.push({ type: 'Trades', uuid: 'other', dataExt: {}, data: [[1, 'buy']] })
        state.panes[0].overlays[0].dataSource = 'other'
        expect(() => restoreChartData(copyChartState(state), data)).toThrow('A candle must contain')
    })

    it.each([false, true])('preserves candle/volume sharing through JSON with includeData=%s', includeData => {
        const { data, rows, snapshot } = fixture()
        data.panes![0].overlays!.unshift({ uuid: 'volume', type: 'Volume', data: rows })
        const state = copyChartState(JSON.parse(JSON.stringify(snapshot(includeData))))
        expect(state.panes[0].overlays[0].dataSource).toBe('candles')
        const restored = restoreChartData(state, includeData ? {} : data)
        const [volume, candles] = restored.panes![0].overlays!
        expect(volume.data).toBe(candles.data)
        expect(candles.data).toEqual(rows)
    })
})
