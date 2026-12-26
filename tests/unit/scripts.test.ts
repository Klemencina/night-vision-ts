import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/core/se/webWork', () => ({
    default: { instance: () => ({ exec: () => Promise.resolve({}) }) }
}))

const overlay = (name: string, body: string) => `// NavyJS~0.2-lite
[OVERLAY name=${name}, ctx=Canvas, version=1.0.0]
${body}
`

// A page has no parsed scripts until its first chart. Load a fresh module for each test.
async function setup() {
    vi.resetModules()
    const tools = (await import('../../src/core/navy/tools')).default
    const decomment = vi.spyOn(tools, 'decomment')
    const { Scripts } = await import('../../src/core/scripts')
    return { decomment, Scripts }
}

describe('shared built-in scripts', () => {
    let warn: ReturnType<typeof vi.spyOn>
    let error: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        error = vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => { vi.restoreAllMocks() })

    it('parses the bundled scripts once for all charts', async () => {
        const { decomment, Scripts } = await setup()
        const first = new Scripts('a')
        await first.init()
        // Indicators are parsed on load, overlays wait until they are drawn
        expect(decomment).toHaveBeenCalledTimes(Object.keys(first.iScripts).length)

        void first.prefabs.Candles.make
        void first.prefabs.Candles.static
        const parsed = decomment.mock.calls.length
        expect(parsed).toBe(Object.keys(first.iScripts).length + 1)

        const second = new Scripts('b')
        await second.init()
        await first.init()
        expect(second.prefabs.Candles.make).toBe(first.prefabs.Candles.make)
        expect(second.prefabs.Candles.static.yRange([[0, 1, 5, 0, 2]])).toEqual([5, 0])
        expect(decomment).toHaveBeenCalledTimes(parsed)
    })

    it('compiles every bundled overlay to the same code as the parser', async () => {
        const { Scripts } = await setup()
        const Parser = (await import('../../src/core/navy/parser')).default
        const scripts = new Scripts('a')
        await scripts.init()
        const overlays = scripts.srcLib.flatMap(src => new Parser(src).overlays)
        expect(Object.keys(scripts.prefabs)).toEqual(overlays.map(ov => ov.tagProps.name))
        for (const ov of overlays) {
            const prefab = scripts.prefabs[ov.tagProps.name]
            expect(Object.keys(prefab))
                .toEqual(['name', 'author', 'version', 'ctx', 'redrawOnCursor', 'make', 'static'])
            expect(prefab.make.toString()).toBe(ov.prefab.toString())
            expect(String(Object.entries(prefab.static))).toBe(String(Object.entries(ov.static)))
        }
        // Errors in bundled code would otherwise appear only when the overlay is drawn
        expect(warn).not.toHaveBeenCalled()
        expect(error).not.toHaveBeenCalled()
    })

    it('keeps changes to a built-in script on one chart', async () => {
        const { Scripts } = await setup()
        const first = new Scripts('a'), second = new Scripts('b')
        await first.init()
        await second.init()
        const make = second.prefabs.Candles.make
        first.prefabs.Candles.make = () => 'changed'
        first.prefabs.Candles.ctx = 'changed'
        first.prefabs.Candles.static.yRange = () => null
        first.prefabs.Spline.static = { yRange: () => null }
        first.iScripts.SMA.code.update = 'changed'
        first.iScripts.SMA.propsMeta![0].def = -1
        first.iScripts.SMA.propsMeta!.push({ name: 'extra', type: 'number', def: 0 })
        delete first.prefabs.Trades
        expect(first.prefabs.Candles.make({})).toBe('changed')
        expect(first.prefabs.Spline.static.yRange()).toBeNull()

        const third = new Scripts('c')
        await third.init()
        for (const chart of [second, third]) {
            expect(chart.prefabs.Candles.make).toBe(make)
            expect(chart.prefabs.Candles.ctx).toBe('Canvas')
            expect(chart.prefabs.Candles.static.yRange([[0, 1, 5, 0, 2]])).toEqual([5, 0])
            expect(chart.prefabs.Spline.static).toEqual({})
            expect(chart.iScripts.SMA.code.update).not.toBe('changed')
            expect(chart.iScripts.SMA.propsMeta!.map(x => x.name)).not.toContain('extra')
            expect(chart.iScripts.SMA.propsMeta![0].def).not.toBe(-1)
            expect(chart.prefabs.Trades).toBeDefined()
        }
    })

    it('registers custom scripts and overrides on one chart only', async () => {
        const { Scripts } = await setup()
        const first = new Scripts('a'), second = new Scripts('b')
        await first.init([overlay('Candles', 'meta() => 42'), overlay('Custom', 'draw() { }')])
        await second.init()
        expect(first.prefabs.Candles.make({ lib: {} }).meta()).toBe(42)
        expect(first.prefabs.Candles.static).toEqual({})
        expect(first.prefabs.Custom).toBeDefined()
        expect(second.prefabs.Candles.make).not.toBe(first.prefabs.Candles.make)
        expect(second.prefabs.Candles.static.yRange).toBeTypeOf('function')
        expect(second.prefabs.Custom).toBeUndefined()

        await first.init()
        expect(first.prefabs.Candles.make).toBe(second.prefabs.Candles.make)
        expect(first.prefabs.Custom).toBeUndefined()
    })

    it('reports broken custom scripts while loading, on each chart that uses them', async () => {
        const { Scripts } = await setup()
        const broken = overlay('Broken', 'draw() { let = = }')
        await expect(new Scripts('a').init([broken])).rejects.toThrow(SyntaxError)
        await expect(new Scripts('b').init([broken])).rejects.toThrow(SyntaxError)
        await expect(new Scripts('c').init()).resolves.toBeUndefined()
    })

    it('fails while loading when the page forbids code generation', async () => {
        const { Scripts } = await setup()
        const scripts = new Scripts('a')
        vi.stubGlobal('Function', function () { throw new EvalError('blocked by CSP') })
        try {
            await expect(scripts.init()).rejects.toThrow('blocked by CSP')
            expect(scripts.prefabs).toEqual({})
        } finally {
            vi.unstubAllGlobals()
        }
        await scripts.init()
        expect(scripts.prefabs.Candles.make).toBeTypeOf('function')
    })
})
