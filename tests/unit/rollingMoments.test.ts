import { beforeEach, describe, expect, it, vi } from 'vitest'
import se from '../../src/core/se/script_engine'
import TS from '../../src/core/se/script_ts'
import { keepsHistory, MIN_ROLLING, moments } from '../../src/core/se/rollingMoments'
import { Scripts } from '../../src/core/scripts'

const LEN = 100

// Plain window scans, written in the script itself so they see the same series
const SCAN = `
    let scan = (src, len) => {
        let sum = 0
        for (let i = 0; i < len; i++) sum = sum + src[i]
        let avg = sum / len
        let sqd = 0
        for (let i = 0; i < len; i++) {
            let d = src[i] + -avg
            sqd += d * d
        }
        return { avg: avg, dev: Math.sqrt(sqd / len) }
    }
`
const COMPARE = `${SCAN}
    let s = scan(close, $props.length)
    let bands = bb(close, $props.length, 2)
    Spline([
        sma(close, $props.length)[0], s.avg,
        stdev(close, $props.length)[0], s.dev,
        bands[0][0], s.avg,
        bands[1][0], s.avg + s.dev * 2,
        bands[2][0], s.avg - s.dev * 2,
        bbw(close, $props.length, 2)[0], 2 * (s.dev * 2) / s.avg
    ])
`

let seed: number
const random = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32
const candle = (i: number, close: any) => [i * 60000, close, close, close, close, 1]
const output = (uuid = 'a') => (self as any).paneStruct[0].overlays.find((x: any) => x.prod === uuid).data

function setup(closes: any[], scripts: Record<string, string>, length = LEN): void {
    se.data.ohlcv.data = closes.map((x, i) => candle(i, x))
    ;(self as any).scriptLib.iScripts = Object.fromEntries(
        Object.entries(scripts).map(([id, update]) => [id, { code: { update } }])
    )
    ;(self as any).paneStruct[0].scripts = Object.keys(scripts).map(id => ({
        uuid: id, type: id, props: { length }
    }))
}

const update = (i: number, close: any) => se.update([candle(i, close)], { data: { id: 'tick' } })

// Rows are [t, result, expected, result, expected, ...]
function expectPairs(rows: any[][], relative = 1e-12): void {
    for (const [t, ...row] of rows) {
        for (let i = 0; i < row.length; i += 2) {
            const [x, y] = [row[i], row[i + 1]]
            if (Object.is(x, y) || Math.abs(x - y) <= Math.abs(y) * relative) continue
            throw new Error(`Column ${i / 2} at ${t / 60000}: ${x} instead of ${y}`)
        }
    }
}

beforeEach(() => {
    seed = 1
    Object.assign(se, {
        data: { ohlcv: { id: 'ohlcv', data: [] } },
        map: {}, queue: [], delta_queue: [], update_queue: [], mods: {}, sett: {},
        tf: 60000, running: false, _restart: false, send: vi.fn()
    })
    Object.assign(self, {
        scriptLib: { prefabs: { Spline: {} }, iScripts: {} },
        paneStruct: [{ uuid: 'pane', scripts: [], overlays: [] }]
    })
})

describe('rolling mean and deviation', () => {
    it('reads a fixed number of values per candle', () => {
        const read = (len: number) => {
            let reads = 0
            const src = new Proxy(TS('src', [], len), {
                get(target, key, receiver) {
                    if (typeof key === 'string' && /^\d+$/.test(key)) reads++
                    return Reflect.get(target, key, receiver)
                }
            })
            const env: any = { bar: 0, tss: { src }, shared: {}, windows: new Map() }
            const target = Array.from({ length: len }, random)
            Object.assign(src, target)
            se.keepsHistory = true
            const step = () => {
                src.pop()
                src.unshift(random())
                env.bar++
                reads = 0
                moments(env, src, len, 'id')
                return reads
            }
            for (let i = 0; i < len; i++) step()
            let total = 0
            for (let i = 0; i < len * 4; i++) total += step()
            return total / (len * 4)
        }
        expect(read(100)).toBeLessThan(5)
        expect(read(1000)).toBeLessThan(5)
    })

    it('matches window scans through history, live revisions, appends and edits', async () => {
        const closes = Array.from({ length: 1000 }, () => 100 + random())
        setup(closes, { a: COMPARE })
        await se.exec_all()
        expect(se.keepsHistory).toBe(true)
        expect(output()[LEN - 2][1]).toBeNaN()
        expect(output()[LEN - 1][1]).not.toBeNaN()
        for (let i = 1000; i < 1250; i++) {
            update(i - 1, 1e15) // A bad tick, revised right after
            update(i - 1, 100 + random())
            update(i, 100 + random())
        }
        expectPairs(output())

        // Shared arrays are reused, the length changes
        await se.exec_sel({ a: { length: 137 } })
        for (let i = 1250; i < 1300; i++) update(i, 100 + random())
        expectPairs(output())

        // Live values equal a full recalculation
        const live = output().map((x: any[]) => [...x])
        ;(self as any).paneStruct[0].overlays = []
        await se.exec_all()
        expectPairs(output().map((x: any[], i: number) =>
            [x[0], ...x.slice(1).flatMap((y, j) => [live[i][j + 1], y])]))
    })

    it.each([
        ['values that are missing', [NaN, undefined, null]],
        ['infinite values', [Infinity, -Infinity]],
        ['huge values', [1e15, -1e15, 1e200]]
    ])('recovers after %s leave the window', async (_name, bad) => {
        const closes = Array.from({ length: 1200 }, () => 100 + random())
        bad.forEach((x, i) => (closes[300 + i * 150] = x as number))
        setup(closes, { a: COMPARE })
        await se.exec_all()
        expectPairs(output())
        expect(output().at(-1)[1]).toBeCloseTo(100.5, 0)
    })

    it.each([
        ['constant', () => 0.1],
        ['zero', () => 0],
        ['nearly flat', () => 100000.01 + (random() - 0.5) * 2e-6]
    ])('gives the result of a scan for %s prices', async (_name, price) => {
        setup(Array.from({ length: 500 }, price), { a: COMPARE })
        await se.exec_all()
        expectPairs(output(), 0)
    })

    it('keeps short windows bit-identical', async () => {
        const closes = Array.from({ length: 500 }, () => 100 + random())
        setup(closes, { a: COMPARE }, MIN_ROLLING - 1)
        await se.exec_all()
        expectPairs(output(), 0)
    })

    it.each([
        ['calls are conditional', `
            let use = iter % 230 < 200
            let s = scan(close, LEN)
            Spline(use ? [stdev(close, LEN)[0], s.dev] : [0, 0])
        `],
        ['the length changes', `
            let len = iter % 300 < 150 ? LEN : LEN + 7
            Spline([sma(close, len)[0], scan(close, len).avg])
        `],
        ['the current value is changed after a call', `
            let before = sma(close, LEN)[0]
            let s = scan(close, LEN)
            close[0] = close[0] * 2
            Spline([before, s.avg])
        `],
        ['a series is sampled to a higher timeframe', `
            Spline([sma(close5m, LEN)[0], scan(close5m, LEN).avg])
        `],
        ['the buffer is cut', `
            Spline([sma(close, LEN)[0], scan(close, LEN).avg])
            if (iter % 250 === 249) buffsize(close, 20)
        `]
    ])('matches window scans when %s', async (_name, code) => {
        const closes = Array.from({ length: 1000 }, () => 100 + random())
        setup(closes, { a: SCAN + code.replaceAll('LEN', String(LEN)) })
        await se.exec_all()
        expect(se.keepsHistory).toBe(true)
        expectPairs(output())
    })

    it('scans windows while any script can rewrite older values', async () => {
        const closes = Array.from({ length: 600 }, () => 100 + random())
        setup(closes, { a: 'if (iter > 300) close[7] = 5', b: COMPARE })
        await se.exec_all()
        expect(se.keepsHistory).toBe(false)
        expectPairs(output('b'), 0)
    })

    it('does not count a candle that a failed script kept from a local series', async () => {
        const closes = Array.from({ length: 400 }, () => 100 + random())
        setup(closes, {
            a: 'if (close[0] === 777) throw new Error("Bad tick")',
            b: `${SCAN}
                let r = ts(close[0])
                Spline([sma(r, ${LEN})[0], scan(r, ${LEN}).avg])`
        })
        await se.exec_all()
        expect(() => update(400, 777)).toThrow('Bad tick')
        for (let i = 0; i < 3; i++) update(400, 100 + random())
        for (let i = 401; i < 450; i++) update(i, 100 + random())
        expectPairs(output('b'))
    })
})

describe('script history check', () => {
    it.each([
        'close[0] = 5', 'let x = ts(1); x[0] += close[3]', 'let [a, b] = bb(close, 20, 2)',
        'let {a, b: c} = $props', 'for (let i = 0; i < 9; i++) { s += close[i] }',
        'let r = []; r.push(close[1] >= close[2])', 'if (close[1] == 2 || close[2] <= 1) n++',
        'pane.self.Spline(close[1] / 2)', 'let f = ({a, b}) => ({a: close[1]}); f({a: 1})',
        'Spline(close[1] !== 5 ? close[2] : close[3])'
    ])('accepts %s', code => expect(keepsHistory(code)).toBe(true))

    it.each([
        'close[1] = 5', 'close[i] += 5', 'close[1]++', '--close[1]', '++(close[1])',
        '(close[1]) = 5', '[close[1]] = [5]', '({a: close[1]} = x)', '({a: close[1], b} = x)',
        'for (close[1] of x) {}', 'pair[0][3] = 1', 'close[1] ??= 5', 'close[1] >>>= 5',
        'close[1] __navy_literal_0__ = 5', 'close.length = 3', 'close.fill(1)',
        'close[__navy_literal_0__](1)', '(close[k])(1)', 'close[k]`__navy_literal_0__`',
        'let f = close.reverse', 'delete close[1]', 'x.constructor(1)', 'Object.assign(close, x)',
        'self.tss.a = close', 'shared.close = x', 'pane.env.tss = x', 'close.__len__ = 3',
        'clos\\u0065[1] = 2', 'f.call(close, 1)'
    ])('rejects %s', code => expect(keepsHistory(code)).toBe(false))

    it('accepts every built-in indicator', async () => {
        // Parse the library without starting a worker
        const scripts: Scripts = Object.assign(Object.create(Scripts.prototype), {
            ww: { exec: vi.fn() }, prefabs: {}, iScripts: {}
        })
        await scripts.init()
        const types = Object.keys(scripts.iScripts)
        expect(types.length).toBeGreaterThan(20)
        ;(self as any).scriptLib = { prefabs: scripts.prefabs, iScripts: scripts.iScripts }
        ;(self as any).paneStruct[0].scripts = types.map(type => ({ uuid: type, type, props: {} }))
        se.data.ohlcv.data = Array.from({ length: 5 }, (_, i) => candle(i, i + 1))
        await se.exec_all()
        expect(types.filter(x => !se.map[x].env.keepsHistory)).toEqual([])
    })
})
