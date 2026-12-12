import { describe, expect, it, vi } from 'vitest'
import GridMaker from '../../src/core/gridMaker'
import Const from '../../src/stuff/constants'

vi.mock('../../src/core/scripts', () => ({ default: { instance: () => ({ prefabs: {} }) } }))
vi.mock('../../src/core/metaHub', () => ({ default: { instance: () => ({
    getPreSampler: () => undefined,
    getAutoPrec: () => undefined,
    setAutoPrec: () => {}
}) } }))

function makeGrid(
    src: number[][],
    indexBased: boolean,
    { first = 0, timeFrame = Const.MINUTE, timezone = 0, range: requestedRange }:
        { first?: number; timeFrame?: number; timezone?: number; range?: [number, number] } = {}
) {
    const data = src.slice(first)
    const interval = indexBased ? 1 : timeFrame
    const start = indexBased ? 0 : 1700000040000
    const range: [number, number] = requestedRange ?? [
        start - interval, start + 20 * Const.DAY / Const.MINUTE * interval
    ]
    const hub = {
        indexBased,
        panes: () => [{ overlays: [{ id: 0, settings: {}, dataSubset: data }] }],
        mainOv: { dataSubset: data, dataView: { src, i1: first, i2: src.length - 1 } }
    }
    const grid = GridMaker(0, {
        hub,
        meta: { ohlc: () => undefined },
        props: {
            interval,
            timeFrame,
            range,
            timezone,
            width: 1000,
            config: Const.ChartConfig,
            ...{ id: 'grid-maker-test', ctx: { measureText: () => ({ width: 50 }) } }
        },
        settings: {},
        height: 300
    })
    grid.setMaxSidebar([0, 50])
    return { layout: grid.create(), range, interval }
}

describe('horizontal positions for sparse views', () => {
    it.each([false, true])('keeps one candle drawable with indexBased=%s', indexBased => {
        const data = [[1700000040000, 100, 102, 98, 101, 5]]
        const { layout, range, interval } = makeGrid(data, indexBased)
        expect(layout.spacex).toBe(950)
        expect(layout.pxStep).toBe(950 * interval / (range[1] - range[0]))
        expect(Number.isFinite(layout.startx)).toBe(true)
        const x = (layout as unknown as { ti2x: (t: number, i: number) => number }).ti2x(data[0][0], 0)
        expect(Number.isFinite(x)).toBe(true)
    })
})

describe('calendar grid lines', () => {
    const row = (time: number) => [time, 100, 102, 98, 101, 5]

    it.each([false, true])('ranks the first bar after a local year boundary with indexBased=%s', indexBased => {
        const timezone = 5.5
        const midnight = Date.UTC(2024, 0, 1)
        const src = [-4, -3, -2, -1, 2, 3, 4].map(offset =>
            row(midnight - timezone * Const.HOUR + offset * Const.MINUTE)
        )
        const { layout } = makeGrid(src, indexBased, {
            timezone,
            range: indexBased ? [0, 6] : [src[0][0], src[6][0]]
        })
        const x = Math.floor(layout.spacex * (indexBased ? 4 / 6 : 6 / 8))
        expect(layout.xs).toContainEqual([x, midnight + 2 * Const.MINUTE, Const.YEAR, 1])
    })

    it.each([false, true])('keeps offscreen month alignment across leap day with indexBased=%s', indexBased => {
        const march = Date.UTC(2024, 2, 1)
        const src = Array.from({ length: 28 * 24 }, (_, i) =>
            row(march + (i - 24) * Const.HOUR)
        )
        const first = 12 * 24
        const { layout } = makeGrid(src, indexBased, {
            timeFrame: Const.HOUR,
            first,
            range: indexBased ? [first, src.length - 1] : [src[first][0], src.at(-1)![0]]
        })
        const line = layout.xs.find(([, t]) => t === march)
        expect(line?.[0]).toBeLessThan(0)
        expect(line?.slice(2)).toEqual([Const.MONTH, 1])
    })
})
