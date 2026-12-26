import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import se from '../../src/core/se/script_engine'
import ScriptStd from '../../src/core/se/script_std'
import { Scripts } from '../../src/core/scripts'

const CUSTOM = '\n[INDICATOR name=Custom, version=1.0.0]\n[UPDATE]\n'
const LENGTHS = [1, 21, 32, 100]

let seed: number
const random = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32
const candle = (i: number, close: any) => [i * 60000, close, close, close, close, i % 7]
const outputs = () => (self as any).paneStruct[0].overlays.map((x: any) => x.data)

// Parse the library without starting a worker
async function library(custom: string[] = []): Promise<Record<string, any>> {
    const scripts: Scripts = Object.assign(Object.create(Scripts.prototype), {
        ww: { exec: vi.fn() }, prefabs: {}, iScripts: {}
    })
    await scripts.init(custom)
    return scripts
}

async function run(closes: any[], lib: Record<string, any>, types: string[], lengths = LENGTHS) {
    se.data.ohlcv.data = closes.map((x, i) => candle(i, x))
    ;(self as any).scriptLib = { prefabs: lib.prefabs, iScripts: lib.iScripts }
    ;(self as any).paneStruct = [{ uuid: 'pane', overlays: [], scripts: types.flatMap(type =>
        lengths.map(length => ({ uuid: type + length, type, props: { length } }))
    ) }]
    await se.exec_all()
}

const regular = (lib: Record<string, any>) => ({
    ...lib,
    iScripts: Object.fromEntries(Object.entries(lib.iScripts as Record<string, any>)
        .map(([k, x]) => [k, { ...x, builtIn: false }]))
})

beforeEach(() => {
    seed = 1
    Object.assign(se, {
        data: { ohlcv: { id: 'ohlcv', data: [] } },
        map: {}, queue: [], delta_queue: [], update_queue: [], mods: {}, sett: {},
        tf: 60000, running: false, _restart: false, send: vi.fn()
    })
})

afterEach(() => vi.restoreAllMocks())

describe('historical windows', () => {
    it.each<[string, (i: number) => any]>([
        ['random', () => 100 + random()],
        ['constant', () => 0.1],
        ['nearly flat', () => 100000.01 + (random() - 0.5) * 2e-6],
        ['spiky', () => (random() < 0.02 ? 1e15 : 1e-8 * random())],
        ['negative', () => random() - 0.5],
        ['negative zero', () => -0],
        ['overflowing', () => 1e308 * random()],
        ['NaN', i => (i % 170 === 50 ? NaN : random())],
        ['infinite', i => (i % 170 === 50 ? Infinity : i % 170 === 90 ? -Infinity : random())],
        ['missing', i => (i % 170 === 50 ? undefined : random())],
        ['null', i => (i % 170 === 50 ? null : random())]
    ])('are bit-identical to regular scans for %s prices', async (_name, price) => {
        const closes = Array.from({ length: 603 }, (_, i) => price(i))
        const lib = await library()
        const results: any[] = []
        for (const scripts of [regular(lib), lib]) {
            await run(closes, scripts, ['SMA', 'BB', 'BBW', 'CCI'])
            const rows = outputs().map((x: any[]) => x.map(row => [...row]))
            for (let i = 602; i < 610; i++) {
                se.update([candle(i, 5), candle(i, 6 + i / 7)], { data: { id: 'tick' } })
            }
            await se.exec_sel({ SMA21: { length: 64 }, BB100: { length: 99 } })
            results.push([rows, outputs(), se.close.__len__, [...se.close]])
        }
        // toEqual() compares numbers with Object.is()
        expect(results[1]).toEqual(results[0])
    })

    it('replace nearly all of the scanning', async () => {
        const reads = vi.spyOn(ScriptStd.prototype, '_i')
        await run(Array.from({ length: 1000 }, random), await library(), ['SMA', 'BB', 'BBW'], [100])
        // Only the warm-up (100 candles) and up to 3 last candles are scanned
        expect(reads.mock.calls.length).toBeLessThan(103 * 100 * 8)
        expect(se.history).toBeNull()
    })

    it.each([
        ['is on the chart', [CUSTOM + 'if (iter > 50) close[7] = 5'], ['Custom', 'SMA']],
        ['replaces a built-in one', [CUSTOM.replace('Custom', 'SMA') + 'close[7] = 5'], ['SMA', 'BB']]
    ])('are not used when a custom script %s', async (_name, custom, types) => {
        const lib = await library(custom)
        const closes = Array.from({ length: 300 }, random)
        const used = vi.spyOn(se, 'step').mockImplementation(function (this: any, ...args) {
            expect(se.history).toBeNull()
            return Object.getPrototypeOf(se).step.apply(se, args)
        })
        await run(closes, lib, types)
        expect(used).toHaveBeenCalledTimes(300)
    })

    it('stay in use while a custom script is only installed', async () => {
        const lib = await library([CUSTOM])
        expect(Object.keys(lib.iScripts).filter(x => !lib.iScripts[x].builtIn)).toEqual(['Custom'])
    })

    it('keep the buffer size of the series', async () => {
        const lib = await library()
        const sizes = []
        for (const scripts of [regular(lib), lib]) {
            await run([1, 2, 3, 4, 5, 6, 7], scripts, ['SMA', 'EMA'], [1, 30])
            sizes.push(se.close.__len__)
        }
        expect(sizes[1]).toBe(sizes[0])
    })

    it('do not outlive a failed calculation', async () => {
        const lib = await library()
        const step = vi.spyOn(se, 'limit').mockImplementationOnce(() => {
            expect(se.history).not.toBeNull()
            throw new Error('Failed')
        })
        await expect(run([1, 2, 3], lib, ['SMA'])).rejects.toThrow('Failed')
        step.mockRestore()
        expect(se.history).toBeNull()
    })
})
