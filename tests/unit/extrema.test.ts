import { describe, expect, it, vi } from 'vitest'
import ScriptStd, { type ScriptEnv } from '../../src/core/se/script_std'
import TS from '../../src/core/se/script_ts'

describe('window extrema', () => {
    const methods = ['highest', 'highestbars', 'lowest', 'lowestbars'] as const

    it('keeps the most recent tie and reads revisions to current and older bars', () => {
        const std = new ScriptStd({ tss: {} } as ScriptEnv)
        const src = TS('src', [NaN, 4, -2, 4, -2])
        const read = (len: number) => methods.map(name => std[name](src, len, 'test')[0])

        expect(read(0)).toEqual([-Infinity, -0, Infinity, -0])
        expect(src.__len__).toBeUndefined()
        expect(read(1)).toEqual([-Infinity, -0, Infinity, -0])
        expect(read(1000)).toEqual([4, -1, -2, -2])
        src[0] = -2
        src[3] = 9
        expect(read(1000)).toEqual([9, -3, -2, -0])
        expect(read(2.5)).toEqual([4, -1, -2, -0])
        expect(src.__len__).toBe(1000)
    })

    it('rechecks a resampled source when the current candle changes', () => {
        const std = new ScriptStd({ tss: {} } as ScriptEnv)
        const src = TS('sample', [1, 7, NaN, 3])
        src.__tf__ = 300000
        const high = std.highest(src, 200, 'test')
        expect(high[0]).toBe(7)
        src[0] = 9
        expect(std.highest(src, 200, 'test')).toBe(high)
        expect(high[0]).toBe(9)
        src.length = 0
        expect(std.highest(src, 200, 'test')[0]).toBe(-Infinity)
    })

    it.each(methods)('%s tracks a whole window without checking each index', name => {
        const std = new ScriptStd({ tss: {} } as ScriptEnv)
        const track = vi.spyOn(std, '_i')
        const src = TS('src', [1], 7)
        std[name](src, 1000, 'test')
        expect(src.__len__).toBe(1002)
        std[name](src, 1002.1, 'test')
        expect(src.__len__).toBe(1007)
        expect(track.mock.calls.length).toBeLessThanOrEqual(2)
    })
})
