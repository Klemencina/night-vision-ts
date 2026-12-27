import { beforeEach, describe, expect, it, vi } from 'vitest'
import se from '../../src/core/se/script_engine'
import Sym from '../../src/core/se/symbol'

const M = 60000
const DAY = 1440 * M
const start = Date.UTC(2024, 0, 1)
let calls = 0

// Volumes of mixed magnitude, their sum depends on the order
const candle = (i: number, time = start + i * M): any[] => {
    const close = 100 + 10 * Math.sin(i / 50) + Math.cos(i * 3)
    return [time, close - 0.5, close + 1, close - 1, close, (i % 7) * 0.1 + (i % 11 ? 0 : 1e9)]
}
const output = () => (self as any).paneStruct[0].overlays[0].data
const update = (...rows: any[][]) => se.update(rows, { data: { id: 'tick' } })

async function run(code: string, rows: any[][], dss: Record<string, any[][]> = {}) {
    ;(self as any).scriptLib.iScripts.Daily = { code: { update: code } }
    se.data = { ohlcv: { id: 'ohlcv', data: rows } } as any
    for (const id in dss) se.data[id] = { id, data: dss[id] } as any
    await se.exec_all()
}

// Aggregates rows from scratch
function aggregate(rows: any[][], from: number, to: number) {
    const sub = rows.filter(row => row[0] >= from && row[0] < to)
    return [
        sub[0][1],
        Math.max(...sub.map(row => row[2])),
        Math.min(...sub.map(row => row[3])),
        sub[sub.length - 1][4],
        sub.reduce((sum, row) => sum + row[5], 0)
    ]
}

vi.mock('../../src/core/se/sampler', async load => {
    const { default: Sampler } = await load<typeof import('../../src/core/se/sampler')>()
    return {
        default: (type: string, auto?: boolean) => {
            const sample = Sampler(type, auto)
            return function (this: any, x: number, t?: number) {
                calls++
                sample.call(this, x, t)
            }
        }
    }
})

const OHLCV = 'Spline([a.open[0], a.high[0], a.low[0], a.close[0], a.vol[0]])'

beforeEach(() => {
    calls = 0
    Object.assign(se, {
        data: {},
        map: {},
        queue: [],
        delta_queue: [],
        update_queue: [],
        mods: {},
        sett: {},
        tf: M,
        running: false,
        _restart: false,
        send: vi.fn()
    })
    Object.assign(self, {
        scriptLib: { prefabs: { Spline: {} }, iScripts: {} },
        paneStruct: [
            { uuid: 'pane', scripts: [{ uuid: 'a', type: 'Daily', props: {} }], overlays: [] }
        ]
    })
})

describe('higher timeframe symbols', () => {
    it('matches a full aggregation on every candle with one sampler pass', async () => {
        // Two days with a gap
        const rows = Array.from({ length: 2880 }, (_, i) => candle(i)).filter(
            (_, i) => i < 700 || i > 900
        )
        await run(`let a = sym('1D'); ${OHLCV}`, rows)
        const historyCalls = calls

        // The symbol is created on the first candle and sampled from the second
        expect(output()[0].slice(1)).toEqual(Array(5).fill(undefined))
        for (let i = 1; i < rows.length; i++) {
            const t = rows[i][0]
            expect(output()[i]).toEqual([t, ...aggregate(rows, t - (t % DAY), t + M)])
        }
        expect(historyCalls).toBe(5 * (rows.length - 1))
    })

    it('streams revisions and new candles with one sampler pass', async () => {
        const rows = Array.from({ length: 1400 }, (_, i) => candle(i))
        await run(`let a = sym('1D'); ${OHLCV}`, rows.slice())
        calls = 0
        const revised = [...rows[1399].slice(0, 4), 104, 0.7]
        update(revised)
        rows[1399] = revised
        expect(output().at(-1).slice(1)).toEqual(aggregate(rows, start, start + DAY))
        update([...revised.slice(0, 4), 103, 0.3], candle(1400), candle(1401))
        rows[1399] = [...revised.slice(0, 4), 103, 0.3]
        rows.push(candle(1400), candle(1401))
        expect(output().at(-1).slice(1)).toEqual(aggregate(rows, start, start + DAY))
        // Five samplers, for one revision and two passes per appended candle
        expect(calls).toBeLessThanOrEqual(5 * 6)

        update(candle(1440))
        expect(output().at(-1).slice(1)).toEqual(candle(1440).slice(1))
    })

    it('samples late rows of a dataset that does not line up with the chart', async () => {
        const rows = Array.from({ length: 300 }, (_, i) => candle(i))
        const trades = Array.from({ length: 200 }, (_, i) => [
            start + i * 97000 + 13,
            50 + (i % 17),
            0.1 * (i % 5)
        ])
        await run(`let a = sym(shared.dss.trades.data, { tf: '1H' }); ${OHLCV}`, rows, { trades })
        const full = trades.map(([t, x, vol]) => [t, x, x, x, x, vol])
        const at = (t: number) => aggregate(full, t - (t % (60 * M)), t + M)

        for (const i of [10, 61, 125, 299]) expect(output()[i].slice(1)).toEqual(at(rows[i][0]))
        trades.push([trades[199][0] + 1, 80, 3])
        full.push([trades[200][0], 80, 80, 80, 80, 3])
        update(candle(300))
        expect(output().at(-1).slice(1)).toEqual(at(start + 300 * M))
    })

    it('samples the bucket when the window moves or the script changes a value', async () => {
        const rows = Array.from({ length: 200 }, (_, i) => candle(i))
        await run(
            `
            let a = sym('5m', { window: '7m' })
            let b = sym('1H')
            Spline([a.close[0], a.vol[0], b.high[0]])
            if (iter % 10 === 0) b.high[0] = 0
        `,
            rows
        )
        for (let i = 1; i < rows.length; i++) {
            const t = rows[i][0]
            const t0 = t - 2 * M
            const [, , , close, vol] = aggregate(rows, t0 - (t0 % (5 * M)), t + M)
            const [, high] = aggregate(rows, t - (t % (60 * M)), t + M)
            expect(output()[i].slice(1)).toEqual([close, vol, high])
        }
    })

    it('samples a bucket with both text and number prices', async () => {
        const rows = ['9', '10', 9.5, 2].map((high, i) => [start + i * M, 1, high, 1, 1, 1])
        await run(`let a = sym('1D'); Spline(a.high[0])`, rows)
        // Each pass over the bucket compares the text values with the previous result
        expect(output().map((row: any[]) => row[1])).toEqual([undefined, '9', 9.5, '10'])
    })

    it('samples edits of arrays owned by the script', async () => {
        const rows = Array.from({ length: 10 }, (_, i) => candle(i))
        await run(
            `
            shared.own = shared.own || []
            shared.own.push([t, 1, 1, 1, 1, 1])
            if (iter > 2) shared.own[iter - 2][5] += 1
            let a = sym(shared.own, { tf: '1D' })
            Spline(a.vol[0])
        `,
            rows
        )
        expect(
            output()
                .slice(1)
                .map((row: any[]) => row[1])
        ).toEqual([2, 3, 5, 7, 9, 11, 13, 15, 17])
    })

    it('samples edits of older chart candles', async () => {
        const rows = Array.from({ length: 200 }, (_, i) => candle(i))
        await run(
            `
            if (iter % 10 === 0 && iter > 90) ohlcv[iter - 90][5] += 7
            let a = sym('1D')
            ${OHLCV}
        `,
            rows
        )
        // The last row sees every edit made on the way
        expect(output().at(-1).slice(1)).toEqual(aggregate(rows, start, start + DAY))
        expect(output()[150][5]).not.toBe(candle(150)[5])
        rows[20][4] = 1
        rows[21][3] = -5
        update([...rows[199]])
        expect(output().at(-1).slice(1)).toEqual(aggregate(rows, start, start + DAY))
    })

    it('keeps the rows before a broken one', async () => {
        const rows = Array.from({ length: 50 }, (_, i) => candle(i))
        await run(`let a = sym('1D'); ${OHLCV}`, rows)
        const sym = Object.values((self as any).paneStruct[0].scripts[0].env.syms)[0] as Sym
        rows[30] = null as any
        expect(() => sym.update(null, se.t)).toThrow()
        expect([sym.close[0], sym.vol[0]]).toEqual(
            aggregate(rows.slice(0, 30), start, start + DAY).slice(3)
        )
    })

    it('reads each field of a script row once and in order', async () => {
        const log: string[] = []
        const names = ['time', 'open', 'high', 'low', 'close', 'vol']
        const row = (i: number) => {
            const target: any[] = [start + i * M, 1, 0, 1, 1, 1]
            names.forEach((name, k) => {
                const value = target[k]
                Object.defineProperty(target, k, {
                    get: () => {
                        log.push(name + i)
                        // A different value on every read, and a view of the unfinished candle
                        if (k === 2) return log.filter(x => x === name + i).length + 10
                        if (k === 5 && sym) seen.push(sym.high[0], sym.close[0])
                        return value
                    }
                })
            })
            return target
        }
        let sym: Sym | undefined
        const seen: number[] = []
        se.data = { ohlcv: { id: 'ohlcv', data: [candle(0)] } } as any
        const rows = [row(0), row(1), row(2)]
        sym = new Sym(rows, { id: 'own', tf: '1D' })
        log.length = 0
        sym.update(null, start + 2 * M)

        // Skip the timestamps read to find the first row
        expect(log.slice(log.indexOf('open0') - 1)).toEqual(
            [0, 1, 2].flatMap(i => names.map(name => name + i))
        )
        expect(sym.high[0]).toBe(11)
        expect(seen).toEqual([11, 1, 11, 1, 11, 1])
    })

    it('stops at the field that throws', async () => {
        se.data = { ohlcv: { id: 'ohlcv', data: [candle(0)] } } as any
        for (const [field, expected] of [
            [1, [1, 5, 5, 5, 5]],
            [2, [1, 5, 5, 5, 5]],
            [3, [1, 9, 5, 5, 5]],
            [4, [1, 9, 2, 5, 5]],
            [5, [1, 9, 2, 6, 5]]
        ] as [number, number[]][]) {
            const broken = [start + M, 7, 9, 2, 6, 3]
            Object.defineProperty(broken, field, {
                get: () => {
                    throw new Error('broken')
                }
            })
            const sym = new Sym([[start, 1, 5, 5, 5, 5], broken], { id: 'own', tf: '1D' })
            expect(() => sym.update(null, start + M)).toThrow('broken')
            expect([sym.open[0], sym.high[0], sym.low[0], sym.close[0], sym.vol[0]]).toEqual(
                expected
            )
        }
    })
})
