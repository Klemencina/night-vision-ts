import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Scripts as ScriptsType } from '../../src/core/scripts'

// Every test runs in a fresh worker, reached only through its messages
const HEAD = '// NavyJS ~ 0.2-lite\n[INDICATOR name=Custom, version=1.0.0]\n'
const REWRITE = '\n[UPDATE]\nif (iter % 20 === 10) close[5] = 777\n'

let seed: number
const random = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32
const candle = (i: number, close: any) => [i * 60000, close, close, close, close, i % 7]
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
    const { default: ColumnRun } = await import('../../src/core/se/columns')
    await import('../../src/core/se/worker')
    const columns = vi.spyOn(ColumnRun.prototype, 'calculate')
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
        columns, exec,
        load: (rows: any[]) => exec('upload-data', {
            meta: { tf: 60000, range: [0, 1] }, dss: { ohlcv: rows.map(x => x && [...x]) }
        }),
        run: (scripts: [string, any][]) => exec('exec-all-scripts', [{
            uuid: 'pane', overlays: [], scripts: scripts.map(([type, length], i) => ({
                uuid: type + i, type, props: { length }, settings: {}
            }))
        }]),
        output: () => (self as any).paneStruct[0].overlays
            .map((x: any) => [x.prod, x.data.map((row: any[]) => [...row])])
    }
}

type Session = Awaited<ReturnType<typeof createWorker>>

// Do the same with the original loop only & compare the results.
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

describe('columns', { timeout: 20000 }, () => {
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
        const { columns } = await compare(async x => {
            await x.load(candles(300, () => 100))
            await x.run([['SMA', 32], [type, 32]])
            first = x.output()
            await x.exec('exec-sel', { SMA0: { length: 33 } })
            return [first, x.output()]
        }, [code])
        expect(columns).not.toHaveBeenCalled()
        // The rewritten price is in the average, so the original loop ran
        expect(first.find((x: any) => x[0] === 'SMA0')[1][280][1]).toBeGreaterThan(100)
    })

    it('stay off after a custom script could change the worker', async () => {
        const patch = `${HEAD}Object.getPrototypeOf(self.std).sma = function(src, len, _id) {
            return this.ts(5, _id)
        }`
        const { columns } = await compare(async x => {
            await x.load(candles(300))
            await x.run([['Custom', 1]])
            await x.run([['SMA', 32]])
            return x.output()
        }, [patch])
        expect(columns).not.toHaveBeenCalled()
    })

    it('are off when a custom script replaces a built-in one later', async () => {
        const { payload } = await library([HEAD.replace('Custom', 'BB') + REWRITE])
        await compare(async x => {
            await x.load(candles(300, () => 100))
            await x.run([['SMA', 32], ['BB', 33]])
            x.columns.mockClear()
            await x.exec('upload-scripts', payload)
            await x.exec('exec-sel', { SMA0: { length: 30 }, BB1: { length: 33 } })
            expect(x.columns).not.toHaveBeenCalled()
            return x.output()
        })
    })

    it('stay on while a custom script is only installed', async () => {
        const { columns, load, run } = await createWorker([HEAD + REWRITE])
        await load(candles(300))
        await run([['SMA', 32]])
        expect(columns).toHaveBeenCalled()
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
