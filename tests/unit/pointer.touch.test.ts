import { expect, it, vi } from 'vitest'
import Input from '../../src/core/input/pointer'
import { Events } from '../../src/core/events'

it('queues the latest pinch once per chart frame and ignores locked or destroyed input', () => {
    const input = new Input()
    input.events = new Events('touch')
    input.meta = { scrollLock: false }
    input.hub = { mainOv: { data: [[0], [100]], dataSubset: Array(50) } }
    input.layout = {
        width: 100, height: 100, A: -1, B: 100, $hi: 100, $lo: 0,
        scaleIndex: 'right', scaleSpecs: { log: false }, settings: {}, ti: t => t
    }
    input.interval = 1
    input.range = [0, 100]
    input.pinch = { t: 100, r: input.range.slice() }
    const change = vi.fn()
    const frame = new Set<() => void>()
    input.events.on('test:range-changed', change)
    input.events.on('chart:schedule-input', (apply: () => void) => frame.add(apply))
    const move = (scale: number) => {
        input.pendingPinchScale = scale
        input.scheduleTouchRangeUpdate()
    }

    move(1.5)
    move(2)
    expect(frame.size).toBe(1)
    expect(change).not.toHaveBeenCalled()
    const [apply] = frame
    apply()
    expect(change).toHaveBeenCalledWith([25, 75])

    input.meta.scrollLock = true
    move(3)
    apply()
    input.meta.scrollLock = false
    move(4)
    input.destroy()
    apply()
    expect(change).toHaveBeenCalledTimes(1)
})
