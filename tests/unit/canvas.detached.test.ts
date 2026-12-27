import { afterEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import Botbar from '../../src/components/Botbar.svelte'
import Canvas from '../../src/components/renderers/Canvas.svelte'
import Events from '../../src/core/events'

vi.mock('../../src/core/primitives/botbar', () => ({ default: { body() {}, panel() {} } }))
vi.mock('../../src/core/dataHub', () => ({ default: { instance: () => ({}) } }))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Events.release('detached')
})

function stubFrames() {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        setTransform() {}, scale() {}, measureText: () => ({ width: 1 }), clearRect() {}
    } as any)
    // Runs the requested frames and returns how many there were.
    return () => {
        const current = frames.splice(0)
        current.forEach(callback => callback(0))
        flushSync()
        return current.length
    }
}

const props = { id: 'detached', colors: {}, config: {}, cursor: {} }

it('sets up canvases of a detached chart in one frame', async () => {
    const runFrames = stubFrames()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const target = document.createElement('div')
    const botbar = mount(Botbar, { target, props: { props, layout: { botbar: { width: 300, height: 28 } } } })
    const grid = mount(Canvas, { target, props: {
        id: 0, props, rr: { id: 0, layers: [] }, layout: { width: 300, height: 100, sbMax: [0, 0] }
    } })
    flushSync()

    expect(runFrames()).toBe(2)
    expect([...target.querySelectorAll('canvas')].map(canvas => canvas.style.width)).toEqual(['300px', '300px'])
    expect(runFrames()).toBe(0)
    expect(warn).not.toHaveBeenCalled()
    await unmount(botbar)
    await unmount(grid)
})

it('attaches input to an empty grid once it gets a size', async () => {
    const runFrames = stubFrames()
    const layout = { width: 300, height: 0, sbMax: [0, 0] }
    const grid = mount(Canvas, { target: document.createElement('div'), props: {
        id: 0, props, rr: { id: 0, layers: [] }, layout
    } })
    flushSync()
    const input = { setup: vi.fn(async () => {}), destroy: vi.fn() }
    grid.attach(input)
    runFrames()
    expect(runFrames()).toBe(0)
    expect(input.setup).not.toHaveBeenCalled()

    Events.instance('detached').emitSpec('rr-0-0', 'update-rr', { ...layout, height: 100 })
    flushSync()
    expect(runFrames()).toBe(1)
    expect(input.setup).toHaveBeenCalledOnce()
    expect(runFrames()).toBe(0)
    await unmount(grid)
    expect(input.destroy).toHaveBeenCalledOnce()
})
