import { afterEach, expect, it, vi } from 'vitest'
import { cancelChart, scheduleChart } from '../../src/core/chartFrame'

afterEach(() => vi.unstubAllGlobals())

it('applies all chart inputs before drawing and leaves requeued input for the next frame', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    const log: string[] = []
    const source = () => log.push('source')
    const peer = () => log.push('peer')
    const removed = () => log.push('removed')
    const input = () => {
        log.push('input')
        scheduleChart(peer)
        cancelChart(removed)
        if (log.length === 1) scheduleChart(source, input)
    }
    scheduleChart(source, input)
    scheduleChart(removed, () => log.push('removed input'))
    scheduleChart(peer, () => {
        log.push('peer input')
        scheduleChart(source)
    })
    frames.shift()!(0)
    expect(log).toEqual(['input', 'peer input', 'source', 'peer'])
    frames.shift()!(16)
    expect(log.slice(4)).toEqual(['input', 'source', 'peer'])
    expect(frames).toHaveLength(0)
})

it('cancels a stale draw after an immediate update but keeps queued gestures', () => {
    const cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(2))
    vi.stubGlobal('cancelAnimationFrame', cancel)
    const draw = vi.fn()
    scheduleChart(draw)
    cancelChart(draw, true)
    expect(cancel).toHaveBeenCalledWith(1)
    scheduleChart(draw, vi.fn())
    cancelChart(draw, true)
    expect(cancel).toHaveBeenCalledTimes(1)
    cancelChart(draw)
    expect(cancel).toHaveBeenCalledWith(2)
})
