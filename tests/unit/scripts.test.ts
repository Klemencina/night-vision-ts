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
    const parsers: any[] = []
    vi.doMock('../../src/core/navy/parser', async original => {
        const { default: Parser } = await original<{ default: any }>()
        return { default: class extends Parser {
            constructor(src: string) {
                super(src)
                parsers.push(this)
            }
        } }
    })
    // Records what the shared cache holds for each overlay
    const cached: any[] = []
    vi.doMock('../../src/core/navy/parserOv', async original => {
        const module = await original<any>()
        return { ...module, compileOverlay: (ov: any) => {
            cached.push(ov)
            return module.compileOverlay(ov)
        } }
    })
    const { Scripts } = await import('../../src/core/scripts')
    return { parsers, cached, Scripts }
}

function deepFreeze(value: any): void {
    if (!value || typeof value !== 'object') return
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
}

// Loading all scripts anew can exceed the default timeout on a busy machine
describe('shared built-in scripts', { timeout: 30000 }, () => {
    let warn: ReturnType<typeof vi.spyOn>
    let error: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        error = vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        vi.doUnmock('../../src/core/navy/parser')
        vi.doUnmock('../../src/core/navy/parserOv')
        vi.restoreAllMocks()
    })

    it('parses the bundled scripts once and compiles separate functions for each chart', async () => {
        const { parsers, Scripts } = await setup()
        const first = new Scripts('a'), second = new Scripts('b')
        await first.init()
        expect(parsers).toHaveLength(first.srcLib.length)
        await second.init()
        await first.init()
        expect(parsers).toHaveLength(first.srcLib.length)

        for (const name of Object.keys(first.prefabs)) {
            const a = first.prefabs[name], b = second.prefabs[name]
            expect(a.make).not.toBe(b.make)
            expect(a.static).not.toBe(b.static)
            for (const key of Object.keys(a.static)) expect(a.static[key]).not.toBe(b.static[key])
        }
    })

    it('gives every chart the same scripts as a separate parser', async () => {
        const { Scripts } = await setup()
        const { default: Parser } = await vi.importActual<{ default: any }>('../../src/core/navy/parser')
        for (const id of ['a', 'b', 'c']) {
            const scripts = new Scripts(id)
            await scripts.init()
            const parsers = scripts.srcLib.map(src => new Parser(src))
            const overlays = parsers.flatMap(x => x.overlays)
            expect(Object.keys(scripts.prefabs)).toEqual(overlays.map(ov => ov.tagProps.name))
            for (const ov of overlays) {
                const prefab = scripts.prefabs[ov.tagProps.name]
                expect(prefab.make.toString()).toBe(ov.prefab.toString())
                expect(String(Object.entries(prefab.static))).toBe(String(Object.entries(ov.static)))
            }
            for (const ind of parsers.flatMap(x => x.indicators)) {
                const { init, update, post, propsMeta } = ind
                expect(scripts.iScripts[ind.tagProps.name])
                    .toMatchObject({ code: { init, update, post }, propsMeta })
            }
        }
        expect(warn).not.toHaveBeenCalled()
        expect(error).not.toHaveBeenCalled()
    })

    it('shares only parsed text and never writes to it', async () => {
        const { parsers, cached, Scripts } = await setup()
        const first = new Scripts('a')
        await first.init()
        await first.init()
        expect(cached.map(ov => ov.tagProps.name)).toEqual(Object.keys(first.prefabs))
        for (const ov of cached) {
            // Compiled `static` and `prefab` objects would outlive their chart
            expect(Object.keys(ov)).toEqual(['tagProps', 'code', 'staticCode', 'flags'])
            expect([ov.code, ov.staticCode, ov.flags].map(x => typeof x)).toEqual(Array(3).fill('string'))
            deepFreeze(ov)
        }
        for (const parser of parsers) deepFreeze(parser.indicators)
        const scripts = new Scripts('b')
        await scripts.init()
        // A frozen object would throw if a chart received it instead of a copy
        for (const prefab of Object.values(scripts.prefabs)) {
            prefab.static.extra = prefab.ctx = 'changed'
            prefab.make = () => {}
        }
        for (const script of Object.values(scripts.iScripts)) {
            script.code.init = script.name = 'changed'
            script.propsMeta!.forEach(meta => { meta.def = 'changed' })
            script.propsMeta!.push({ name: 'extra', type: 'number', def: 0 })
        }
    })

    it('keeps changes to a built-in script on one chart', async () => {
        const { Scripts } = await setup()
        const first = new Scripts('a'), second = new Scripts('b')
        await first.init()
        await second.init()
        const make = second.prefabs.Candles.make.toString()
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
            expect(chart.prefabs.Candles.make.toString()).toBe(make)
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
        const make = second.prefabs.Candles.make.toString()
        expect(first.prefabs.Candles.make.toString()).not.toBe(make)
        expect(second.prefabs.Candles.static.yRange).toBeTypeOf('function')
        expect(second.prefabs.Custom).toBeUndefined()

        await first.init()
        expect(first.prefabs.Candles.make.toString()).toBe(make)
        expect(first.prefabs.Custom).toBeUndefined()
    })

    it('reports broken custom scripts while loading, on each chart that uses them', async () => {
        const { Scripts } = await setup()
        const broken = overlay('Broken', 'draw() { let = = }')
        await expect(new Scripts('a').init([broken])).rejects.toThrow(SyntaxError)
        await expect(new Scripts('b').init([broken])).rejects.toThrow(SyntaxError)
        await expect(new Scripts('c').init()).resolves.toBeUndefined()
    })

    it.each([0, 1])('fails while loading when code generation is blocked after %i charts', async count => {
        const { Scripts } = await setup()
        for (let i = 0; i < count; i++) await new Scripts(`open-${i}`).init()
        const scripts = new Scripts('a')
        vi.stubGlobal('Function', function () { throw new EvalError('blocked by CSP') })
        try {
            await expect(scripts.init()).rejects.toThrow('blocked by CSP')
            expect(scripts.prefabs).toEqual({})
            expect(error).toHaveBeenCalledOnce()
        } finally {
            vi.unstubAllGlobals()
        }
        await scripts.init()
        expect(scripts.prefabs.Candles.make).toBeTypeOf('function')
    })
})
