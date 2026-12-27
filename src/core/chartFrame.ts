type Callback = () => void
type Frame = Map<Callback, Set<Callback>>

let queued: Frame = new Map()
let frameId: number | null = null
let applying: Frame | null = null

export function scheduleChart(draw: Callback, input?: Callback): void {
    // Range handlers can update other charts. Include those draws in this
    // frame, but leave new gestures for the next one.
    const frame = applying && !input ? applying : queued
    if (!frame.has(draw)) frame.set(draw, new Set())
    if (input) frame.get(draw)!.add(input)
    if (frame === queued) frameId ??= requestAnimationFrame(runFrame)
}

export function cancelChart(draw: Callback, keepInput = false): void {
    if (keepInput && queued.get(draw)?.size) return
    queued.delete(draw)
    if (!keepInput) applying?.delete(draw)
    if (!queued.size && frameId !== null) {
        cancelAnimationFrame(frameId)
        frameId = null
    }
}

function runFrame(): void {
    const frame = queued
    queued = new Map()
    frameId = null
    applying = frame
    for (const inputs of frame.values()) {
        for (const input of inputs) run(input)
    }
    applying = null
    for (const draw of frame.keys()) run(draw)
}

function run(callback: Callback): void {
    try {
        callback()
    } catch (error) {
        // Report handler errors without skipping other inputs or charts.
        queueMicrotask(() => { throw error })
    }
}
