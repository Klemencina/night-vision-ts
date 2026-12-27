import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/core/se/worker?worker&inline', () => ({
    default: class {
        postMessage = vi.fn()
        terminate = vi.fn()
    }
}))

import { instance, release } from '../../src/core/scripts'
import WebWork from '../../src/core/se/webWork'

const overlay = (name: string) => `// Navy ~ 0.2-lite
[OVERLAY name=${name}, ctx=Canvas, version=1.0.0]
draw(ctx) {}`
const indicator = (name: string) => `// Navy ~ 0.2-lite
[INDICATOR name=${name}, version=1.0.0]
[UPDATE]
Spline(close[0])`

describe('script provenance sent to the worker', () => {
    const id = 'provenance'
    const setup = () => {
        const scripts = instance(id)
        const exec = vi.spyOn(scripts.ww, 'exec').mockResolvedValue({})
        return async (...srcs: string[]) => {
            await scripts.init(srcs)
            return exec.mock.lastCall![1] as any
        }
    }

    afterEach(() => {
        release(id)
        WebWork.release(id)
    })

    it('marks definitions by their source position and never by name', async () => {
        const upload = setup()
        const bundled = await upload()
        expect(bundled).toMatchObject({ builtinsOnly: true, safeOverlays: true })
        expect(Object.values(bundled.iScripts).every((x: any) => x.builtIn)).toBe(true)

        const custom = await upload(indicator('EMA'), indicator('Mine'), overlay('PriceMarker'))
        expect(custom).toMatchObject({ builtinsOnly: false, safeOverlays: true })
        expect(custom.iScripts.EMA.builtIn).toBe(false)
        expect(custom.iScripts.Mine.builtIn).toBe(false)
        expect(custom.iScripts.SMA.builtIn).toBe(true)
    })

    it.each([
        ['shipped prefab', 'Spline'],
        ['name in a shipped source', 'Math'],
        ['lowercase standard function', 'sma'],
        ['name the compiler generates', 'std_sma'],
        ['dotted name', 'Price.Marker'],
        ['dollar sign', 'Price$'],
        ['object prototype', 'constructor'],
        ['prototype setter', '__proto__']
    ])('requires full runs for a custom overlay using a %s', async (_, name) => {
        const upload = setup()
        expect((await upload(overlay(name))).safeOverlays).toBe(false)
        expect((await upload(overlay('PriceMarker'), overlay(name))).safeOverlays).toBe(false)
        expect((await upload(overlay('PriceMarker'))).safeOverlays).toBe(true)
        expect((await upload()).safeOverlays).toBe(true)
    })
})
