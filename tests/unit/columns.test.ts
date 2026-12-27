import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Runs the same history twice, with columns & with the original loop only, and
// compares everything the engine holds: outputs, buffers, their sizes and holes
const MINUTE = 60000

let seed = 1
const random = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32
const integer = (from: number, to: number) => from + Math.floor(random() * (to - from + 1))

type Row = any[]
type Script = [type: string, props?: object, settings?: object]
function candles(n: number, change: (row: Row, i: number) => any = x => x): Row[] {
    let price = 100
    return Array.from({ length: n }, (_, i) => {
        const open = price
        price = Math.max(1, open + (random() - 0.5) * 4)
        const high = Math.max(open, price) + random()
        const low = Math.min(open, price) - random()
        return change([i * MINUTE, open, high, low, price, random() * 100], i)
    })
}

async function createEngine(columns: boolean, change?: (lib: any) => void) {
    vi.resetModules()
    const { Scripts } = await import('../../src/core/scripts')
    const { default: se } = await import('../../src/core/se/script_engine')
    const { setBuiltIns } = await import('../../src/core/se/shippedScripts')
    const { default: ColumnRun } = await import('../../src/core/se/columns')
    const { default: Utils } = await import('../../src/stuff/utils')
    const upload = vi.fn()
    await Object.assign(Object.create(Scripts.prototype), { ww: { exec: upload, revision: 0, libraryRevision: 0 } }).init()
    const lib = upload.mock.calls[0][1]
    change?.(lib)
    // Without the list all indicators are custom, and the original loop is used
    setBuiltIns(columns ? lib.builtIns : [], lib.iScripts)
    let panes: any[] = []
    const enter = () => Object.assign(self, { scriptLib: lib, paneStruct: panes })
    const attempt = async (f: () => any) => {
        enter()
        try {
            return void (await f())
        } catch (e: any) {
            return `${e.name}: ${e.message}`
        }
    }
    return {
        se, lib, ColumnRun, Utils, attempt,
        run(scripts: Script[], rows: any[], options: object = {}) {
            panes = [{ id: 0, uuid: 'pane', overlays: [], scripts: scripts.map(([type, props, settings], i) =>
                ({ uuid: type + i, type, props: { ...props }, settings })) }]
            Object.assign(se, {
                data: { ohlcv: { id: 'ohlcv', data: rows.map(x => Array.isArray(x) ? [...x] : x) } },
                map: {}, mods: {}, sett: {}, queue: [], delta_queue: [], update_queue: [],
                tf: MINUTE, range: [0, 1], running: false, send: () => {}, ...options
            })
            return attempt(() => se.exec_all())
        },
        edit: (delta: object) => attempt(() => se.exec_sel(structuredClone(delta))),
        tick: (rows: Row[]) => attempt(() => se.update(structuredClone(rows), { data: { id: 'x' } })),
        state: () => [
            panes[0].overlays.map((x: any) => [x.name, x.type, x.prod, x.settings, x.props, x.data]),
            [se.open, se.high, se.low, se.close, se.vol, se.tss], se.iter, se.t, se.running,
            se.shared?.onclose, se.shared?.event, se.data.ohlcv.data.slice(-20),
            Object.entries(se.map).map(([id, x]) =>
                [id, x.props, x.env.tss, Object.keys(x.env.pane.name2ov)])
        ]
    }
}

type Engine = Awaited<ReturnType<typeof createEngine>>
let fast: Engine, original: Engine
let types: string[]
let kernels: typeof import('../../src/core/se/columnKernels')
let sourceHash: typeof import('../../src/core/se/shippedScripts').sourceHash

beforeAll(async () => {
    original = await createEngine(false)
    fast = await createEngine(true)
    types = fast.lib.builtIns
    kernels = await import('../../src/core/se/columnKernels')
    sourceHash = (await import('../../src/core/se/shippedScripts')).sourceHash
}, 60000) // Loads the engine twice, which takes a while on a busy machine
afterEach(() => vi.restoreAllMocks())

/** Path of the first difference. 0 & -0, holes & undefined, sizes & orders are different */
function difference(a: any, b: any, path = ''): string | undefined {
    if (Object.is(a, b)) return
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return `${path}: ${a} | ${b}`
    if (Array.isArray(a) && !a[0]?.__id__ && !(a as any).__id__ && typeof a[0] === 'number') {
        // Rows of the overlays
        if (a.length !== b.length) return `${path}.length`
        for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return `${path}.${i}: ${a[i]} | ${b[i]}`
        return
    }
    const keys = Object.keys(a)
    if (Array.isArray(a) && a.length !== b.length || keys.join() !== Object.keys(b).join()) return `${path}: keys`
    for (const k of keys) {
        if (typeof a[k] === 'function') continue
        const found = difference(a[k], b[k], `${path}.${k}`)
        if (found) return found
    }
}

async function both(act: (x: Engine) => Promise<any>, output = true): Promise<any> {
    const expected = await act(original)
    const result = await act(fast)
    expect(result).toEqual(expected)
    const [a, b] = [original, fast].map(x => x.state().slice(output ? 0 : 1))
    expect(difference(a, b)).toBeUndefined()
    return result
}

/** A run, live candles, an edit of settings & more live candles */
async function check(scripts: Script[], rows: any[], options?: object): Promise<any> {
    const error = await both(x => x.run(scripts, rows, options))
    if (error) return error
    const live = async (from: number) => {
        let t = (rows.at(-1)?.[0] ?? 0) + from * MINUTE
        for (let i = 0; i < 9; i++) {
            const row = [t += i % 3 ? 0 : MINUTE, 100, 109 + i, 91 - i, 100 + ((i * 7) % 5), i]
            // Two candles at once, a late one, a broken one
            const batch = i === 4 ? [row, [t += MINUTE, ...row.slice(1)]]
                : i === 5 ? [[t - 5 * MINUTE, 1, 1, 1, 1, 1]]
                    : i === 7 ? [[t, 100, NaN, null, 100]] : [row]
            await both(x => x.tick(batch), i === 8)
        }
    }
    await live(0)
    const delta = Object.fromEntries(scripts.flatMap(([type, props], i) =>
        i % 2 || type === 'SWMA' ? [] : [[type + i, { length: 11, smooth: 4, ...props, start: 7 }]]))
    await both(x => x.edit(delta))
    await live(20)
}

/** Indicators that were calculated in columns */
function watch(): Set<string> {
    const used = new Set<string>()
    const { calculate } = fast.ColumnRun.prototype
    vi.spyOn(fast.ColumnRun.prototype, 'calculate').mockImplementation(function (this: any, id, i) {
        const done = calculate.call(this, id, i)
        if (done) used.add(this.se.map[id].type)
        return done
    })
    return used
}

const all = (): Script[] => types.map(x => [x])
const at = (n: number, f: (row: Row) => any) => (row: Row, i: number) => (i === n ? f(row) : row)
const set = (k: number, value: any) => (row: Row) => Object.assign([...row], { [k]: value })

describe('columns give the results & buffers of the original loop', { timeout: 60000 }, () => {
    it('for all shipped indicators over several blocks', async () => {
        const used = watch()
        await check(all(), candles(5300))
        expect([...used].sort()).toEqual(Object.keys(kernels.default).sort())
    })

    it.each<[string, (row: Row, i: number) => any]>([
        ['flat prices', ([t]) => [t, 100, 100, 100, 100, 0]],
        ['flat periods', (x, i) => (i % 200 < 90 ? [x[0], 100, 100, 100, 100, 0] : x)],
        ['prices that stop', (x, i) => (i > 180 ? [x[0], 100, 100, 100, 100, 1] : x)],
        ['equal highs & lows', x => x.map((v, k) => (k ? Math.round(v / 3) : v))],
        ['zeros of both signs', (x, i) => (i % 9 < 6 ? [x[0], 0, i % 5 < 2 ? -0 : 0, i % 7 < 3 ? -0 : 0, i % 4 ? 0 : -0, -0] : x)],
        ['negative prices', x => [x[0], -x[1], -x[3], -x[2], -x[4], x[5]]],
        ['overflowing prices', (x, i) => (i > 200 ? x.map((v, k) => (k ? v * 1e306 : v)) : x)],
        ['tiny prices', x => x.map((v, k) => (k ? v * 1e-320 : v))],
        ['NaN', at(200, set(4, NaN))],
        ['NaN in high & low', at(200, x => set(3, NaN)(set(2, NaN)(x)))],
        ['Infinity', at(200, set(2, Infinity))],
        ['null', at(200, set(4, null))],
        ['a missing close', at(200, x => x.slice(0, 4))],
        ['a string', at(200, x => set(4, String(x[4]))(x))],
        ['strings only', x => x.map((v, k) => (k ? String(v) : v))],
        ['no volume', x => x.slice(0, 5)],
        ['volume that disappears', (x, i) => (i > 200 ? x.slice(0, 5) : x)],
        ['volume of null, NaN & text', (x, i) => (i > 200 ? set(5, [null, NaN, '7', 5][i % 4])(x) : x)],
        ['volume of text', (x, i) => (i > 200 ? set(5, String(x[5]))(x) : x)],
        ['gaps', (x, i) => [x[0] + (i > 150 ? 1e9 : 0) + (i > 200 ? 7 : 0), ...x.slice(1)]],
        ['a duplicate time', at(200, x => set(0, x[0] - MINUTE)(x))],
        ['a time that goes back', at(200, x => set(0, x[0] - 9 * MINUTE)(x))],
        ['fractional times', x => set(0, x[0] + 0.25)(x)],
        ['a time of NaN', at(200, set(0, NaN))],
        ['huge times', x => set(0, x[0] * 1e12)(x)],
        ['a missing row', at(200, () => null)]
    ])('for %s', async (_name, change) => {
        await check(all(), candles(420, change))
    })

    // Failures have to come at the same candle, with the same rows & buffers
    it.each<[string, any]>([
        ['a BigInt', 123n], ['an object', { toString: 0 }], ['an object with a number', { val: 5 }]
    ])('for a volume of %s', async (_name, volume) => {
        const rows = candles(300, at(203, set(5, volume)))
        const failures = [await check([['VWMA'], ['SMA']], rows), await check([['SMA'], ['VWMA'], ['EMA']], rows)]
        expect(failures.map(x => /^TypeError/.test(x))).toEqual(Array(2).fill(!volume.val))
        if (!volume.val) expect(fast.state()[0].map((x: any) => x[5].length)).toEqual([204, 203, 203])
        expect(await check([['SMA']], rows)).toBeUndefined()
    })

    it.each<[string, (row: Row, i: number) => any]>([
        ['one in the future', at(6, set(0, 1e12))],
        ['one of NaN', at(6, set(0, NaN))],
        ['one of NaN just before a block', at(127, set(0, NaN))],
        ['the lowest safe ones', (x, i) => set(0, -Number.MAX_SAFE_INTEGER + 1499800 + i)(x)],
        ['the highest safe ones', (x, i) => set(0, Number.MAX_SAFE_INTEGER - 1500300 + i)(x)]
    ])('for times with %s', async (_name, change) => {
        await check([['Ichimoku'], ['SMA']], candles(300, change))
        await check([['Ichimoku', { displacement: 1 }]], candles(300, change))
    })

    it('for a block that ends at a time of -0', async () => {
        // The clock of the sampled series stays there, as the last candle comes too early
        const rows = candles(129, (x, i) => set(0, i < 127 ? i - 127 : i === 127 ? -0 : 0.5)(x))
        const used = watch()
        await both(x => x.run([['Ichimoku']], rows, { tf: 1 }))
        expect(used.size).toBe(1)
        const clocks = Object.values<any>(fast.se.map.Ichimoku0.env.tss).flatMap(x => x.__t0__ ?? [])
        expect(clocks).toEqual([0, 0, 0])
    })

    it('for every length of a short history', async () => {
        const rows = candles(135)
        for (let n = 0; n <= 135; n++) {
            if (n > 11 && n < 55 || n > 72 && n < 120) continue
            await both(x => x.run(all(), rows.slice(0, n)))
        }
        await check(all(), candles(129))
    })

    it('around the pauses of the engine', async () => {
        const rows = candles(5066)
        for (const n of [4999, 5000, 5001, 5002, 5063, 5064, 5065, 5066]) {
            await both(x => x.run([['EMA'], ['Stoch'], ['KC']], rows.slice(0, n)))
        }
    })

    it('for random settings', async () => {
        const used = watch()
        for (let round = 0; round < 12; round++) {
            const props = Object.fromEntries(['length', 'fast', 'slow', 'smooth', 'paramK', 'paramD',
                'convLength', 'baseLength', 'laggingLength', 'displacement', 'number', 'step', 'long',
                'short', 'signal'].map(k => [k, integer(1, random() < 0.5 ? 5 : 45)]))
            Object.assign(props, { stddev: random() * 3, mult: random(), trueRange: random() < 0.5 })
            const own = (type: string) => ({ ...props, ...(type === 'SAR' ? {} : { start: integer(1, 20) }) })
            await check(types.map(x => [x, own(x)]), candles(integer(130, 500)))
        }
        expect(used.size).toBeGreaterThan(6)
    })

    it.each<[string, any]>([
        ['a string', '12'], ['a fraction', 12.5], ['zero', 0], ['a negative number', -3], ['null', null],
        ['NaN', NaN], ['an object', { val: 9 }], ['a boolean', true]
    ])('next to indicators with a length of %s', async (_name, length) => {
        const used = watch()
        const odd = types.map((x): Script => [x, { length, smooth: length, paramK: length, max: length }])
        await check([...odd, ['SMA'], ['RSI']], candles(500))
        // Objects can fail at any candle, so nothing is ahead of them
        expect(['EMA', 'RSI', 'SMA'].map(x => used.has(x)))
            .toEqual(typeof length === 'object' && length ? [false, false, false] : [false, true, true])
    })

    it('for long windows next to short ones, and one that is never ready', async () => {
        const used = watch()
        await check([['SMA', { length: 300 }], ['EMA'], ['EMA', { length: 900 }], ['BB', { length: 70 }],
            ['MACD', { fast: 200, slow: 300, smooth: 400 }], ['RSI', { length: 2500 }]], candles(2600))
        expect([...used].sort()).toEqual(['BB', 'EMA', 'MACD', 'SMA'])
    })

    it.each([[100], [700], [5321]])('for the last %i candles', async depth => {
        const used = watch()
        await check(all(), candles(7000), { sett: { script_depth: depth } })
        expect(used.size > 0).toBe(depth > 100)
    })
})

describe('columns leave the run as it was', { timeout: 60000 }, () => {
    /** Copy of the state, as everything goes on after a pause */
    const copy = (x: any): any => {
        if (typeof x !== 'object' || !x) return x
        const y: any = Array.isArray(x) ? new Array(x.length) : {}
        for (const k of Object.keys(x)) if (typeof x[k] !== 'function') y[k] = copy(x[k])
        return y
    }

    /** Run with a function called at every pause. Compares all states & messages */
    async function paused(scripts: Script[], rows: any[], act: (x: Engine, pause: number) => any) {
        const logs = [original, fast].map(() => [] as any[])
        const errors = []
        for (const [k, x] of [original, fast].entries()) {
            let count = 0
            vi.spyOn(x.Utils, 'pause').mockImplementation(async () => {
                logs[k].push(copy(x.state()))
                act(x, count++)
            })
            const send = (type: string, { last_perf: _, ...data }: any) => {
                logs[k].push([type, x.se.iter, x.se.t, type === 'engine-state' ? data : 0])
            }
            errors.push(await x.run(scripts, rows, { send }))
            // An edit that came during the run
            while (x.se.running) await new Promise(resolve => setTimeout(resolve))
            logs[k].push(copy(x.state()))
        }
        expect(errors[1]).toBe(errors[0])
        expect(difference(logs[0], logs[1])).toBeUndefined()
        return logs[1]
    }

    const scripts: Script[] = [['SMA'], ['EMA', { length: 40 }], ['VWMA'], ['MACD'], ['EMA', { length: '9' }]]

    it('with the same state at the same pauses', async () => {
        const used = watch()
        const log = await paused(scripts, candles(15200), () => {})
        // 4 pauses, 4 messages & the end
        expect(log).toHaveLength(9)
        expect(used.has('SMA') && used.has('MACD')).toBe(true)
        await paused(all(), candles(5200), () => {})
    })

    it('for ticks & edits that come during a run', async () => {
        const rows = candles(10100)
        const t = rows.at(-1)![0]
        await paused(scripts, rows, (x, pause) => {
            x.se.update([[t, 1, 9, 1, pause, 5], [t + MINUTE * (pause + 1), 2, 8, 2, 4, 5]], { data: { id: 'x' } })
        })
        await paused(scripts, rows, (x, pause) => {
            if (pause === 1) void x.se.exec_sel({ SMA0: { length: 5 } })
        })
        expect(fast.se.map.SMA0.props.length).toBe(5)
    })

    it.each([[0], [1], [2]])('when it is stopped at pause %i', async stop => {
        const rows = candles(12000)
        await paused(scripts, rows, (x, pause) => (x.se._restart = pause === stop))
        expect(fast.se.iter).toBe(Math.max(0, stop * 5000 - 1))
        await both(x => x.tick([[rows.at(-1)![0] + MINUTE, 1, 2, 0, 1, 1]]))
        await both(x => x.edit({ SMA0: { length: 8 } }))
    })

    it('in the order of execution', async () => {
        await check([['EMA', {}, { execOrder: 3 }], ['BBW', {}, { execOrder: 2 }], ['RSI', {}, { execOrder: 1 }]],
            candles(700))
        expect(Object.keys(fast.se.map)).toEqual(['RSI2', 'BBW1', 'EMA0'])
    })

    it('when an indicator fails later than others are ready', async () => {
        const rows = candles(900, (x, i) => (i < 600 ? [x[0], 5, 5, 5, 5, 5] : x))
        const error = await check([['SMA'], ['SAR', { inc: 1n }], ['EMA']], rows)
        expect(error).toMatch(/^TypeError/)
        expect(fast.se.iter).toBeGreaterThanOrEqual(600)
    })

    it('for modules that follow every candle', async () => {
        const used = watch()
        const [a, b] = await Promise.all([original, fast].map(async x => {
            const log: any[] = []
            const hook = (name: string) => () =>
                void log.push(name, x.se.iter, x.se.t, x.se.shared.onclose, x.se.close[0])
            await x.run([['SMA']], candles(1), {})
            seed = 5
            await x.run([['SMA']], candles(300), { mods: { m: { pre_step: hook('pre'), post_step: hook('post') } } })
            return log
        }))
        expect(b).toEqual(a)
        expect(b).toHaveLength(3000)
        expect(used.size).toBe(0)
    })
})

describe('kernels are used only for the code they repeat', { timeout: 60000 }, () => {
    it.each<[string, string, (code: any) => void]>([
        ['a change in [UPDATE]', 'SMA', code => (code.update = 'close[0] += 10\n' + code.update)],
        ['a change in [INDICATOR]', 'SMA', code =>
            (code.init += "\nprop('extra', { def: (this.std = 1) })")],
        ['a changed function that the others share', 'SMA', code =>
            (code.post = 'Object.getPrototypeOf(self.std).nz = (x, v) => x + 1')],
        ['a new indicator', 'New', code => (code.update = 'close[0] += 10')]
    ])('not in this worker any more after %s', async (_name, type, change) => {
        const before = [original, fast]
        const register = (lib: any) => {
            if (!lib.iScripts[type]) lib.builtIns.push(type)
            lib.iScripts[type] ??= { code: { init: '' } }
            const { code } = lib.iScripts[type]
            const hash = sourceHash(code)
            change(code)
            expect(sourceHash(code)).not.toBe(hash)
        }
        try {
            original = await createEngine(false, register)
            fast = await createEngine(true, register)
            const used = watch()
            const rows = candles(400)
            await both(x => x.run([[type], ['EMA']], rows))
            // Its changes can last longer than the run
            await both(x => x.edit({ EMA1: { length: 12 } }))
            await check([['EMA'], ['RSI']], rows)
            expect(used.size).toBe(0)
        } finally {
            [original, fast] = before
        }
    })

    it('covers the expected indicators', () => {
        const covered = Object.keys(kernels.default)
        const why = 'A shipped indicator without a kernel makes charts with it slow. Add one, or list it here'
        expect(covered.sort(), why).toEqual([
            'ALMA', 'ATR', 'ATRp', 'BB', 'BBW', 'CCI', 'CMO', 'COG', 'DMI', 'EMA', 'HMA', 'Ichimoku',
            'KC', 'KCW', 'MACD', 'MFI', 'MOM', 'ROC', 'RSI', 'Ribbon', 'SAR', 'SMA', 'SWMA', 'Stoch',
            'TSI', 'VWMA', 'WilliamsR'
        ])
        expect(types.filter(x => !covered.includes(x)), why).toEqual([])
        expect(Object.keys(kernels.SOURCES).sort()).toEqual([...types].sort())
    })

    it('knows the text of all shipped indicators', () => {
        for (const type of types) {
            const hash = sourceHash(fast.lib.iScripts[type].code)
            expect(kernels.SOURCES[type], `${type}.navy was changed, so every chart with it lost its fast ` +
                `calculation. Make the same change in columnKernels.ts, set SOURCES.${type} to '${hash}' ` +
                `& then run the tests of this file, which compare both only with a known hash`).toBe(hash)
        }
    })

    it('not next to a custom indicator, or after it', async () => {
        const engine = await createEngine(true)
        const calculate = vi.spyOn(engine.ColumnRun.prototype, 'calculate')
        engine.lib.iScripts.Custom = { code: { init: '', update: 'Spline([iter, t, shared.onclose, close[7]])' } }
        original.lib.iScripts.Custom = engine.lib.iScripts.Custom
        const rows = candles(400)
        for (const x of [original, engine]) await x.run([['SMA'], ['Custom']], rows)
        expect(difference(original.state(), engine.state())).toBeUndefined()
        await engine.run([['SMA']], rows)
        expect(calculate).not.toHaveBeenCalled()
    })

    const digest = (code: string) =>
        createHash('sha256').update(code.replace(/\s+/g, ' ')).digest('hex').slice(0, 12)
    const advice = (name: string, hash: string) => `${name} was changed. Columns repeat what it does. ` +
        `Make the same change in columns.ts & columnKernels.ts, or check that none is needed, ` +
        `run the tests of this file & then set its hash to '${hash}'`

    // Everything here compiles scripts, or keeps & samples their series
    it.each([
        ['pane.ts', 'c218dbdf31c2'],
        ['sampler.ts', '0d4cf39b625c'],
        ['script_env.ts', '50cd12777ffe'],
        ['script_ts.ts', '2612efec132d'],
        ['script_utils.ts', 'af342c347692'],
        ['symstd.ts', '195e08758964']
    ])('%s is the one that was checked', (file, expected) => {
        const hash = digest(readFileSync(`src/core/se/${file}`, 'utf8'))
        expect(expected, advice(file, hash)).toBe(hash)
    })

    it.each<[string, Record<string, string | string[]>]>([
        ['script_std.ts', {
            BUF_INC: '1d11aa3eba5a',
            _add_i: '1b7dd15eb8ca',
            // The second ones of these three track windows of extrema at once, with the same result (#11)
            _index_tracking: ['cacdea676763', 'd9077fbb2fae'],
            _i: '5eaa4caa364e',
            _tsid: 'd0497f867fc0',
            add: 'f1483f72739b',
            alma: '0a5a9ba6486d',
            atr: '846097bc3118',
            avg: '619c73a93b4e',
            bb: '0ab4e2edc66e',
            bbw: 'a13b2072c390',
            cci: '0f9f109046d6',
            change: '6c8bd82f8fee',
            cmo: '5c0d5c4f73d3',
            cog: 'bab9aee7d2e9',
            constructor: 'ff201efd3587',
            dev: 'aed7b82401ec',
            div: '208985c26207',
            dmi: '18738d7d5fc2',
            ema: 'e2682cb74d2e',
            highest: ['b8f5e5910e0d', '64e8beb0d6ba'],
            hma: '715af85c8d51',
            kc: '5db76bb1b89f',
            kcw: '8408dc32c982',
            lowest: ['3423d5ed70ad', 'b31540169a87'],
            macd: 'f2713f4a6148',
            mfi: '0af11e33bf58',
            mom: '85020ebbbe7c',
            mult: 'fbb0947c4caf',
            na: 'bc7fb839b798',
            neg: '82457366d9ba',
            nz: '0566d287127b',
            offset: '728edc195791',
            rma: 'a99257e5cad5',
            roc: 'f87c8f405a7e',
            rsi: 'cb66915fd378',
            sar: 'e723a59ff4e7',
            sma: 'c843d3ef79a6',
            stdev: '2a30bcef2d77',
            stoch: '8db476d174f1',
            sub: 'c4df24876018',
            sum: '5aaf1463256d',
            swma: '9eeb0e0976c6',
            tr: '768ef0e4cf90',
            ts: '90e65faf6643',
            tsi: '691a861e8ddf',
            tstf: '1c20cc2947a6',
            vwma: '70e3422039e5',
            wma: 'ed0773944948',
            wpr: 'b66c7b1bfc92'
        }],
        ['script_engine.ts', {
            DEF_LIMIT: '5319ade97f95', init_state: '6d4e41dcf9d2', limit: 'ea48c4491cf4', start: '4c18f02b860e', step: '53454800e827'
        }]
    ])('%s has the functions that are repeated', (file, expected) => {
        const path = `src/core/se/${file}`
        const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true)
        const hashes: Record<string, string> = {}
        const add = (node: ts.Node, name = 'constructor') => (hashes[name] = digest(node.getText()))
        for (const node of source.statements) {
            if (ts.isVariableStatement(node)) add(node, node.declarationList.declarations[0].name.getText())
            if (!ts.isClassDeclaration(node)) continue
            for (const x of node.members) {
                if (ts.isMethodDeclaration(x) || ts.isConstructorDeclaration(x)) add(x, x.name?.getText())
            }
        }
        for (const [name, known] of Object.entries(expected)) {
            expect([known].flat(), advice(`${name} in ${file}`, hashes[name])).toContain(hashes[name])
        }
    })
})
