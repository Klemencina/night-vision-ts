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

it('waits for a detached canvas without requesting frames and stops on destroy', async () => {
    const runFrames = stubFrames()
    const observers = new Set<() => void>()
    vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: () => void) {}
        observe() { observers.add(this.callback) }
        disconnect() { observers.delete(this.callback) }
    })
    const mountBotbar = (target: Element) => {
        const layout = { botbar: { width: 300, height: 28 } }
        const botbar = mount(Botbar, { target, props: { props, layout } })
        flushSync()
        return botbar
    }
    const target = document.createElement('div')
    const waiting = mountBotbar(target)
    expect(runFrames()).toBe(1)
    expect(runFrames()).toBe(0)
    expect(observers.size).toBe(1)

    observers.forEach(callback => callback()) // Some browsers report the first size at once
    expect(target.querySelector('canvas')!.style.width).toBe('')
    document.body.append(target)
    observers.forEach(callback => callback())
    expect(target.querySelector('canvas')!.style.width).toBe('300px')
    expect(observers.size).toBe(0)
    await unmount(waiting)

    const destroyed = mountBotbar(document.createElement('div'))
    runFrames()
    expect(observers.size).toBe(1)
    await unmount(destroyed)
    expect(observers.size).toBe(0)

    // Attached charts need no observer
    const attached = mountBotbar(target)
    runFrames()
    expect(observers.size).toBe(0)
    expect(target.querySelector('canvas')!.style.width).toBe('300px')
    await unmount(attached)
    target.remove()
})

it('attaches input to an empty grid once it gets a size', async () => {
    const runFrames = stubFrames()
    const layout = { width: 300, height: 0, sbMax: [0, 0] }
    const target = document.body.appendChild(document.createElement('div'))
    const grid = mount(Canvas, { target, props: {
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
    target.remove()
})
