import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Scripts as ScriptsType } from '../../src/core/scripts'

// Every test runs in a fresh worker, reached only through its messages
const HEAD = '// NavyJS ~ 0.2-lite\n[INDICATOR name=Custom, version=1.0.0]\n'
const REWRITE = '\n[UPDATE]\nif (iter % 20 === 10) close[5] = 777\n'

let seed: number
const random = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32
// Text as an opening price leaves the calculation to these windows, not to columns.ts
const candle = (i: number, close: any) => [i * 60000, String(close), close, close, close, i % 7]
const candles = (n: number, price: (i: number) => any = random) =>
    Array.from({ length: n }, (_, i) => candle(i, price(i)))

async function library(custom: string[] = []) {
    const { Scripts } = await import('../../src/core/scripts')
    const exec = vi.fn()
    // Parse the library without starting a worker
    const scripts: ScriptsType = Object.assign(Object.create(Scripts.prototype), { ww: { exec } })
    await scripts.init(custom)
    return { scripts, payload: exec.mock.calls[0][1] }
}

async function createWorker(custom: string[] = [], original = false) {
    vi.resetModules()
    const { payload } = await library(custom)
    const { default: se } = await import('../../src/core/se/script_engine')
    const { default: Windows } = await import('../../src/core/se/historyWindows')
    await import('../../src/core/se/worker')
    const scan = vi.spyOn(Windows.prototype, 'scanMeans')
    const tasks = new Map<string, (message: any) => void>()
    vi.spyOn(self, 'postMessage').mockImplementation((message: any) => {
        tasks.get(message.id)?.(message)
    })
    const exec = (type: string, data: any) => new Promise<any>(resolve => {
        const id = `${type}-${tasks.size}`
        tasks.set(id, resolve)
        self.onmessage!({ data: { type, id, data } } as MessageEvent)
    })
    // Without the list of built-in indicators all of them are treated as custom
    await exec('upload-scripts', original ? { ...payload, builtIns: [] } : payload)
    return {
        se, scan, exec,
        load: (rows: any[]) => exec('upload-data', {
            meta: { tf: 60000, range: [0, 1] }, dss: { ohlcv: rows.map(x => x && [...x]) }
        }),
        run: (scripts: [string, any][]) => exec('exec-all-scripts', [{
            uuid: 'pane', overlays: [], scripts: scripts.map(([type, length], i) => ({
                uuid: type + i, type, props: { length }, settings: {}
            }))
        }]),
        update: (rows: any[]) => exec('update-data', { ohlcv: rows }),
        output: () => (self as any).paneStruct[0].overlays
            .map((x: any) => [x.prod, x.data.map((row: any[]) => [...row])])
    }
}

type Session = Awaited<ReturnType<typeof createWorker>>

// Do the same with the original loops & compare the results.
// toEqual() compares numbers with Object.is()
async function compare(act: (x: Session) => Promise<any>, custom?: string[]): Promise<Session> {
    const start = seed
    const expected = await act(await createWorker(custom, true))
    seed = start
    const session = await createWorker(custom)
    const result = await act(session)
    expect(result).toEqual(expected)
    return session
}

beforeEach(() => void (seed = 1))
afterEach(() => vi.restoreAllMocks())

describe('historical windows', { timeout: 20000 }, () => {
    it.each<[string, (i: number) => any]>([
        ['random', () => 100 + random()],
        ['constant', () => 0.1],
        ['nearly flat', () => 100000.01 + (random() - 0.5) * 2e-6],
        ['spiky', () => (random() < 0.02 ? 1e15 : 1e-8 * random())],
        ['negative', () => random() - 0.5],
        ['negative zero', () => -0],
        ['overflowing', () => 1e308 * random()],
        ['NaN', i => (i % 120 === 9 ? NaN : random())],
        ['infinite', i => (i % 120 === 9 ? Infinity : i % 120 === 60 ? -Infinity : random())]
    ])('give the values of the original loops for %s prices', async (_name, price) => {
        const { scan } = await compare(async x => {
            await x.load(candles(243, price))
            await x.run([['SMA', 32], ['SMA', 100], ['BB', 33], ['BBW', 100], ['CCI', 64], ['EMA', 40]])
            const history = x.output()
            for (let i = 242; i < 246; i++) await x.update([candle(i, 5), candle(i, 6 + i / 7)])
            await x.exec('exec-sel', { SMA0: { length: 50 }, BB2: { length: 21 } })
            return [history, x.output(), x.se.close.__len__, [...x.se.close]]
        })
        expect(scan.mock.calls.length).toBeGreaterThan(100)
    })

    it('replace all scans except the warm-up and the last candles', async () => {
        const { scan, load, run, update } = await createWorker()
        await load(candles(1000))
        const { default: ScriptStd } = await import('../../src/core/se/script_std')
        const reads = vi.spyOn(ScriptStd.prototype, '_i')
        await run([['SMA', 100]])
        expect(reads.mock.calls.length).toBeLessThanOrEqual(103 * 100)
        expect(scan).toHaveBeenCalledTimes(225)
        await update([candle(999, 5), candle(1000, 6)])
        expect(scan).toHaveBeenCalledTimes(225)
    })

    it('leave short windows and other indicators to the original functions', async () => {
        const { se, scan, load, run } = await createWorker()
        await load(candles(300))
        await run([['SMA', 31], ['BB', 21], ['VWMA', 50], ['SMA', 40.5], ['SMA', '40'], ['SMA', 40]])
        const { default: ScriptStd } = await import('../../src/core/se/script_std')
        const replaced = Object.values(se.map).map(x => {
            const names = Object.getOwnPropertyNames(x.env.std)
            const plain = Object.getOwnPropertyNames(new ScriptStd(x.env))
            return x.env.std.sma.toString() !== new ScriptStd(x.env).sma.toString() ||
                names.length !== plain.length
        })
        expect(replaced).toEqual([false, false, false, false, false, true])
        expect(scan.mock.calls.length).toBeGreaterThan(0)
    })

    it.each([
        ['rewrites prices', HEAD + REWRITE],
        ['claims to be built-in', `${HEAD}self.src.builtIn = true
            for (const id in se.map) se.map[id].builtIn = true
            const lib = globalThis.scriptLib
            lib.builtIns = Object.keys(lib.iScripts)
            for (const id in lib.iScripts) lib.iScripts[id].builtIn = true${REWRITE}`],
        ['replaces a built-in one', HEAD.replace('Custom', 'BB') + REWRITE]
    ])('are off next to a custom script that %s', async (_name, code) => {
        const type = /name=(\w+)/.exec(code)![1]
        let first: any
        const { scan } = await compare(async x => {
            await x.load(candles(100, () => 100))
            await x.run([['SMA', 32], [type, 32]])
            first = x.output()
            await x.exec('exec-sel', { SMA0: { length: 33 } })
            return [first, x.output()]
        }, [code])
        expect(scan).not.toHaveBeenCalled()
        // The rewritten price is in the average, so the original loops ran
        expect(first.find((x: any) => x[0] === 'SMA0')[1][80][1]).toBeGreaterThan(100)
    })

    it('stay off after a custom script could change the worker', async () => {
        const patch = `${HEAD}Object.getPrototypeOf(self.std).sma = function(src, len, _id) {
            return this.ts(5, _id)
        }`
        const { scan } = await compare(async x => {
            await x.load(candles(100))
            await x.run([['Custom', 1]])
            await x.run([['SMA', 32]])
            return x.output()
        }, [patch])
        expect(scan).not.toHaveBeenCalled()
    })

    it('are off for functions installed before a custom script came', async () => {
        const borrow = `${HEAD.replace('Custom', 'BB')}
            [UPDATE]
            const std = self.std.se.map.SMA0.env.std
            const average = std.sma.bind(std)
            close[5] = 777
            Spline(average(close, 32, 'test'))`
        const { payload } = await library([borrow])
        await compare(async x => {
            await x.load(candles(140, () => 100))
            await x.run([['SMA', 32], ['BB', 33]])
            x.scan.mockClear()
            await x.exec('upload-scripts', payload)
            await x.exec('exec-sel', { BB1: { length: 33 } })
            expect(x.scan).not.toHaveBeenCalled()
            const output = x.output().find((y: any) => y[0] === 'BB1')[1]
            expect(output.at(-1)[1]).toBeCloseTo(671.21875, 5)
            return x.output()
        })
    })

    it('leave the properties of the engine to custom scripts', async () => {
        const code = `${HEAD}se.history = [77]\n[UPDATE]\nSpline([se.history[0]])`
        const { se } = await compare(async x => {
            await x.load(candles(50))
            await x.run([['Custom', 1]])
            const { type } = await x.update([candle(50, 5)])
            return [type, x.output()]
        }, [code])
        expect((se as any).history).toEqual([77])
        expect((self as any).paneStruct[0].overlays[0].data.at(-1)).toEqual([3000000, 77])
    })

    it('stay on while a custom script is only installed', async () => {
        const { scan, load, run } = await createWorker([HEAD + REWRITE])
        await load(candles(100))
        await run([['SMA', 32]])
        expect(scan).toHaveBeenCalled()
    })

    it('fail at the same broken row and recover the same way', async () => {
        const { scan } = await compare(async x => {
            const rows: any[] = candles(243)
            rows[81] = null
            await x.load(rows)
            const { type, error } = await x.run([['SMA', 31], ['BB', 32]])
            const failed = [type, error.message, x.output(), x.se.iter]
            await x.update([candle(243, 7), candle(244, 8)])
            return [failed, x.output()]
        })
        expect(scan).not.toHaveBeenCalled()
    })

    it('do not evaluate a length that is not a number', async () => {
        const length = () => {
            let calls = 0
            return { valueOf: () => 32 + (calls++ % 5) } as unknown as number
        }
        const { scan, load, run, output } = await createWorker()
        const rows = candles(100)
        await load(rows)
        await run([['SMA', length()]])
        // The loop of sma(), which reads the length on every step
        const len = length()
        const expected = rows.map((row, n) => {
            let sum = 0
            for (let i = 0; i < len; i++) sum = sum + rows[n - i]?.[4]
            return [row[0], sum / len]
        })
        expect(output()[0][1]).toEqual(expected)
        expect(scan).not.toHaveBeenCalled()
    })
})

it('the script library keeps its public shape', async () => {
    const { scripts, payload } = await library([HEAD.replace('Custom', 'SMA')])
    // Both lines are also checked by the compiler
    scripts.parse()
    scripts.iScripts.Mine = { name: 'Mine', author: '', version: '1.0.0', code: { init: '' } }
    expect(Object.keys(scripts.iScripts.BB))
        .toEqual(['name', 'author', 'version', 'code', 'propsMeta'])
    expect(payload.builtIns).toContain('BB')
    expect(payload.builtIns).not.toContain('SMA')
})
