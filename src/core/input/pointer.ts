// Regular mouse/touch input. The object can be
// attached to a renderer.
// ~ Information flow ~
// Input: mouse events / touch events
// Output: internal events

import FrameAnimation from '../../stuff/frame'
import Utils from '../../stuff/utils'
import math from '../../stuff/math'
import Events from '../events'
import DataHub from '../dataHub'
import MetaHub from '../metaHub'

interface Layout {
    scaleIndex: string
    B: number
    A: number
    width: number
    height: number
    $hi: number
    $lo: number
    scaleSpecs: {
        log: boolean
    }
    settings: {
        logScale?: boolean
    }
    ti: (t: number, i: number) => number
}

interface Props {
    id: string
    config: {
        MIN_ZOOM: number
        MAX_ZOOM: number
        SCROLL_WHEEL: string
        ZOOM_MODE: string
    }
    range: number[]
    interval: number
    timeFrame?: number
}

interface View {
    range: number[]
    interval: number
    timeFrame?: number
    shift?: number
}

interface Comp {
    canvas: HTMLCanvasElement
    ctx: CanvasRenderingContext2D
    props: Props
    layout: Layout
    rrUpdId: string
    gridUpdId: string
    id: number
}

interface Drug {
    x: number
    y: number
    r: number[]
    t: number
    o: number
    y_r?: number[]
    B: number
    t0: number
    dx?: number // Distance applied so far, px
    recentMoves: { t: number; x: number }[]
}

interface Pinch {
    t: number
    r: number[]
    scale?: number // Scale applied so far
}

interface Cursor {
    scroll_lock?: boolean
    mode?: string
}

export default class Input {
    MIN_ZOOM!: number
    MAX_ZOOM!: number
    canvas!: HTMLCanvasElement
    ctx!: CanvasRenderingContext2D
    props!: Props
    layout!: Layout
    rrId!: string
    gridUpdId!: string
    gridId!: number
    cursor: Cursor
    oldMeta: Record<string, any>
    range!: number[]
    interval!: number
    timeFrame?: number
    offsetX: number
    offsetY: number
    deltas: number
    wmode!: string
    hub!: any
    meta!: any
    events!: any
    hm?: any
    mc?: any
    drug: Drug | null
    pinch: Pinch | null
    fade?: FrameAnimation
    trackpad?: boolean
    toolPress = false // An overlay took the press, e.g. a drawing tool
    touchRafId: number | null
    pendingPan?: { x: number; y: number }
    pendingPinchScale?: number
    private resizing: 'refresh' | 'last' | null = null
    private disposed = false
    private cursorLocked = false
    private setupGeneration = 0
    private timers = new Set<ReturnType<typeof setTimeout>>()

    // Event handler references
    private _mousemove?: (e: MouseEvent) => void
    private _mouseout?: (e: MouseEvent) => void
    private _mouseup?: (e: MouseEvent) => void
    private _mousedown?: (e: MouseEvent) => void
    private _click?: (e: MouseEvent) => void

    constructor() {
        this.cursor = {}
        this.oldMeta = {}
        this.offsetX = 0
        this.offsetY = 0
        this.deltas = 0
        this.drug = null
        this.pinch = null
        this.touchRafId = null
        this.pendingPan = undefined
        this.pendingPinchScale = undefined
    }

    async setup(comp: Comp): Promise<void> {
        if (this.disposed) return
        const generation = ++this.setupGeneration
        this.MIN_ZOOM = comp.props.config.MIN_ZOOM
        this.MAX_ZOOM = comp.props.config.MAX_ZOOM

        if (Utils.isMobile) this.MIN_ZOOM *= 0.5

        this.canvas = comp.canvas
        this.ctx = comp.ctx
        this.props = comp.props
        this.layout = comp.layout
        this.rrId = comp.rrUpdId
        this.gridUpdId = comp.gridUpdId
        this.gridId = comp.id
        this.cursor = {} // TODO: implement
        this.oldMeta = {} // TODO: implement
        this.range = this.props.range
        this.interval = this.props.interval
        this.timeFrame = this.props.timeFrame
        this.offsetX = 0
        this.offsetY = 0
        this.deltas = 0 // Wheel delta events
        this.wmode = this.props.config.SCROLL_WHEEL

        this.hub = DataHub.instance(this.props.id)
        this.meta = MetaHub.instance(this.props.id)
        this.events = Events.instance(this.props.id)

        // Check if canvas is ready before attaching listeners
        if (!this.canvas) {
            console.warn('Pointer: canvas not ready, skipping setup')
            return
        }

        await this.listeners(generation)
        if (this.disposed || generation !== this.setupGeneration) return
        this.mouseEvents('addEventListener')
    }

    // The grid rebuilt its layers on the same canvas. Keep the listeners and the
    // gesture in progress, reset the rest like a new pointer.
    refresh(props: Props): void {
        if (this.disposed || !this.props) return
        this.props = props
        this.cursor = {}
        this.oldMeta = {}
        this.offsetX = 0
        this.offsetY = 0
        this.deltas = 0
        this.trackpad = undefined
        const { resizing } = this
        this.updateView(props)
        this.resizing = resizing
    }

    // The chart has a new range array or interval. Gestures continue from there:
    // moved by `shift` when candles got new indices, or reset to another range.
    updateView({ range, interval, timeFrame, shift }: View): void {
        if (this.disposed || !this.range) return
        this.resizing = 'refresh'
        const { drug, pinch } = this
        const replaced = range !== this.range
        const rescaled = interval !== this.interval || timeFrame !== this.timeFrame
        this.interval = interval
        this.timeFrame = timeFrame
        // The speed was measured in the old view
        if (shift === undefined && (replaced || rescaled)) this.stopFade()
        if (!replaced) return
        if (!range.length) {
            // No data left to move
            this.drug = this.pinch = null
            return
        }
        if (shift !== undefined) {
            for (const gesture of [drug, pinch]) {
                if (gesture) gesture.r = gesture.r.map(x => x + shift)
            }
        } else {
            const t = range[1] - range[0]
            if (drug) {
                const dt = (t * (drug.dx ?? 0)) / this.layout.width
                drug.t = t
                drug.r = [range[0] - dt, range[1] - dt]
            }
            if (pinch) {
                const scale = pinch.scale ?? 1
                const d = (t * scale - t) * 0.5
                pinch.t = t * scale
                pinch.r = [range[0] - d, range[1] + d]
            }
        }
        this.range = range
    }

    // The layers were rebuilt. The next layout is the last one of the refresh.
    layersReplaced(): void {
        this.resizing = 'last'
    }

    // Other prices can resize the sidebar. If a refresh did that, keep the
    // distance moved so far. Otherwise a drag depends on the current width only.
    setLayout(layout: Layout): void {
        const previous = this.layout
        this.layout = layout
        if (!this.resizing || layout === previous) return
        if (this.resizing === 'last') this.resizing = null
        const { drug } = this
        if (!drug || !previous || previous.width === layout.width) return
        const moved = drug.t * (drug.dx ?? 0)
        const diff = moved / previous.width - moved / layout.width
        drug.r = drug.r.map(ti => ti + diff)
    }

    private stopFade(): void {
        this.fade?.stop()
        this.fade = undefined
    }

    mouseEvents(cmd: 'addEventListener' | 'removeEventListener'): void {
        const events = ['mousemove', 'mouseout', 'mouseup', 'mousedown', 'click'] as const
        events.forEach(e => {
            if (cmd === 'addEventListener') {
                // Save the handler to remove it later
                ;(this as any)['_' + e] = (this as any)[e].bind(this)
            }
            const handler = (this as any)['_' + e]
            if (handler) (this.canvas as any)[cmd](e, handler)
            if (cmd === 'removeEventListener') (this as any)['_' + e] = undefined
        })
    }

    async listeners(generation = this.setupGeneration): Promise<void> {
        const Hamster = await import('hamsterjs')
        if (this.disposed || generation !== this.setupGeneration) return
        const Hammer = await import('hammerjs')
        if (this.disposed || generation !== this.setupGeneration) return

        this.hm = Hamster.default(this.canvas)
        this.hm.wheel((event: any, delta: number) => this.mousezoom(-delta * 50, event))

        let mc = (this.mc = new Hammer.Manager(this.canvas))
        let T = Utils.isMobile ? 10 : 0
        mc.add(new Hammer.Pan({ threshold: T }))
        mc.add(new Hammer.Tap())
        mc.add(new Hammer.Pinch({ threshold: 0 }))
        mc.get('pinch').set({ enable: true })
        if (Utils.isMobile) mc.add(new Hammer.Press())

        mc.on('panstart', (event: any) => {
            if (this.cursor.scroll_lock) return
            if (this.cursor.mode === 'aim') {
                return this.emitCursorCoord(event)
            }
            let scaleId = this.layout.scaleIndex
            let tfrm = this.meta.getYtransform(this.gridId, scaleId)
            this.drug = {
                x: event.center.x + this.offsetX,
                y: event.center.y + this.offsetY,
                r: this.range.slice(),
                t: this.range[1] - this.range[0],
                o: tfrm ? tfrm.offset || 0 : 0,
                y_r: tfrm && tfrm.range ? tfrm.range.slice() : undefined,
                B: this.layout.B,
                t0: Utils.now(),
                recentMoves: []
            }
            this.setCursorLocked(true)
            this.events.emit('cursor-changed', {
                gridId: this.gridId,
                x: event.center.x + this.offsetX,
                y: event.center.y + this.offsetY
            })
        })

        mc.on('panmove', (event: any) => {
            if (Utils.isMobile) {
                this.calcOffset()
                this.propagate('mousemove', this.touch2mouse(event))
            }
            if (this.drug) {
                // Track recent positions for momentum calculation
                const now = Utils.now()
                this.drug.recentMoves.push({ t: now, x: this.range[1] })
                // Keep only the last 5 positions (about 100-150ms of history)
                if (this.drug.recentMoves.length > 5) {
                    this.drug.recentMoves.shift()
                }

                if (this.shouldThrottleTouch(event)) {
                    this.pendingPan = {
                        x: this.drug.x + event.deltaX,
                        y: this.drug.y + event.deltaY
                    }
                    this.scheduleTouchRangeUpdate()
                } else {
                    this.mousedrag(this.drug.x + event.deltaX, this.drug.y + event.deltaY)
                }
                /*this.events.emit('cursor-changed', {
                    gridId: this.gridId,
                    x: event.center.x + this.offsetX,
                    y: event.center.y + this.offsetY
                })*/
            } else if (this.cursor.mode === 'aim') {
                this.emitCursorCoord(event)
            }
        })

        mc.on('panend', (event: any) => {
            if (this.shouldThrottleTouch(event)) {
                this.flushTouchRangeUpdate()
            }
            if (Utils.isMobile && this.drug) {
                this.panFade()
            }
            this.drug = null
            this.toolPress = false
            this.setCursorLocked(false)
        })

        mc.on('tap', (event: any) => {
            if (!Utils.isMobile) return
            this.simMousedown(event)
            if (this.fade) this.fade.stop()
            this.events.emit('cursor-changed', {})
            this.events.emit('cursor-changed', {
                mode: 'explore'
            })
            this.events.emitSpec(this.rrId, 'update-rr')
        })

        mc.on('pinchstart', () => {
            this.drug = null
            this.pinch = {
                t: this.range[1] - this.range[0],
                r: this.range.slice()
            }
        })

        mc.on('pinchend', () => {
            this.flushTouchRangeUpdate()
            this.pinch = null
        })

        mc.on('pinch', (event: any) => {
            if (!this.pinch) return
            if (this.shouldThrottleTouch(event)) {
                this.pendingPinchScale = event.scale
                this.scheduleTouchRangeUpdate()
            } else {
                this.pinchZoom(event.scale)
            }
        })

        mc.on('press', (event: any) => {
            if (!Utils.isMobile) return
            if (this.fade) this.fade.stop()
            this.calcOffset()
            this.emitCursorCoord(event, { mode: 'aim' })
            this.defer(() => this.events.emitSpec(this.rrId, 'update-rr'))
            this.simMousedown(event)
        })

        // TODO: Add only once?
        let add = this.canvas.addEventListener.bind(this.canvas)
        add('gesturestart', this.gesturestart)
        add('gesturechange', this.gesturechange)
        add('gestureend', this.gestureend)
    }

    gesturestart(event: Event): void {
        event.preventDefault()
    }
    gesturechange(event: Event): void {
        event.preventDefault()
    }
    gestureend(event: Event): void {
        event.preventDefault()
    }

    mousemove(event: MouseEvent): void {
        if (Utils.isMobile) return
        event = Utils.adjustMouse(event, this.canvas)
        this.events.emit('cursor-changed', {
            visible: true,
            gridId: this.gridId,
            x: (event as any).layerX,
            y: (event as any).layerY - 1 // Align with the crosshair
        })
        this.calcOffset()
        this.propagate('mousemove', event)
    }

    mouseout(event: MouseEvent): void {
        if (Utils.isMobile) return
        event = Utils.adjustMouse(event, this.canvas)
        this.events.emit('cursor-changed', { visible: false })
        this.propagate('mouseout', event)
    }

    mouseup(event: MouseEvent): void {
        event = Utils.adjustMouse(event, this.canvas)
        this.drug = null
        this.toolPress = false
        this.setCursorLocked(false)
        this.propagate('mouseup', event)
    }

    mousedown(event: MouseEvent): void {
        event = Utils.adjustMouse(event, this.canvas)
        if (Utils.isMobile) return
        this.setCursorLocked(true)
        const handled = event.defaultPrevented
        this.propagate('mousedown', event)
        this.toolPress = !handled && event.defaultPrevented
        if (event.defaultPrevented) return
        this.events.emit('grid-mousedown', [this.gridId, event])
    }

    // Simulated mousedown (for mobile)
    simMousedown(event: any): void {
        event = Utils.adjustMouse(event, this.canvas)
        if (event.srcEvent.defaultPrevented) return
        this.events.emit('grid-mousedown', [this.gridId, event])
        this.propagate('mousemove', this.touch2mouse(event))
        this.events.emitSpec(this.rrId, 'update-rr')
        this.propagate('mousedown', this.touch2mouse(event))
        this.defer(() => {
            this.propagate('click', this.touch2mouse(event))
        })
    }

    // Convert touch to "mouse" event
    touch2mouse(e: any): any {
        this.calcOffset()
        return {
            original: e.srcEvent,
            layerX: e.center.x + this.offsetX,
            layerY: e.center.y + this.offsetY,
            preventDefault: function (this: any) {
                this.original.preventDefault()
            }
        }
    }

    click(event: MouseEvent): void {
        this.propagate('click', event)
    }

    emitCursorCoord(event: any, add: Record<string, any> = {}): void {
        this.events.emit(
            'cursor-changed',
            Object.assign(
                {
                    gridId: this.gridId,
                    x: event.center.x + this.offsetX,
                    y: event.center.y + this.offsetY //+ this.layout.offset
                },
                add
            )
        )
    }

    panFade(): void {
        let dt = Utils.now() - this.drug!.t0
        let dx = this.range[1] - this.drug!.r[1]
        let v = (42 * dx) / dt
        let v0 = Math.abs(v * 0.01)
        if (dt > 500) return
        if (this.fade) this.fade.stop()
        this.fade = new FrameAnimation((self: FrameAnimation) => {
            v *= 0.85
            if (Math.abs(v) < v0) {
                self.stop()
            }
            this.range[0] += v
            this.range[1] += v
            this.changeRange()
        })
    }

    shouldThrottleTouch(event?: any): boolean {
        if (Utils.isMobile) return true
        if (!event) return false
        if (event.pointerType === 'touch') return true
        if (event.srcEvent?.pointerType === 'touch') return true
        if (event.srcEvent?.touches && event.srcEvent.touches.length > 0) {
            return true
        }
        return false
    }

    scheduleTouchRangeUpdate(): void {
        if (this.disposed) return
        if (this.touchRafId !== null) return
        this.touchRafId = requestAnimationFrame(() => {
            this.touchRafId = null
            if (this.disposed) return
            this.flushTouchRangeUpdate()
        })
    }

    flushTouchRangeUpdate(): void {
        let updated = false
        if (this.pendingPan && this.drug) {
            updated = this.mousedrag(this.pendingPan.x, this.pendingPan.y, true) || updated
        }
        if (this.pendingPinchScale !== undefined && this.pinch) {
            updated = this.pinchZoom(this.pendingPinchScale, true) || updated
        }
        if (updated) {
            this.changeRange()
        }
        this.pendingPan = undefined
        this.pendingPinchScale = undefined
    }

    calcOffset(): void {
        let rect = this.canvas.getBoundingClientRect()
        this.offsetX = -rect.x
        this.offsetY = -rect.y
    }

    mousezoom(delta: number, event: any): void {
        if (this.meta.scrollLock) return

        // TODO: for mobile
        if (this.wmode !== 'pass') {
            if (this.wmode === 'click' && !(this.oldMeta as any).activated) {
                return
            }
            event.originalEvent.preventDefault()
            event.preventDefault()
        }

        event.deltaX = event.deltaX || Utils.getDeltaX(event)
        event.deltaY = event.deltaY || Utils.getDeltaY(event)

        let updated = false
        if (Math.abs(event.deltaX) > 0) {
            this.trackpad = true
            if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
                delta *= 0.1
            }
            this.trackpadScroll(event, true)
            updated = true
        }

        if (this.trackpad) delta *= 0.032

        delta = Utils.smartWheel(delta)

        const dpr = window.devicePixelRatio ?? 1

        // TODO: mouse zooming is a little jerky,
        // needs to follow f(mouse_wheel_speed) and
        // if speed is low, scroll shoud be slower
        let data = this.hub.mainOv.dataSubset
        if ((delta < 0 && data.length <= this.MIN_ZOOM) ||
            (delta > 0 && data.length > this.MAX_ZOOM)) {
            if (updated) this.changeRange()
            return
        }
        let k = this.interval / 1000
        let diff = delta * k * data.length
        let tl = this.props.config.ZOOM_MODE === 'tl'
        if (event.originalEvent.ctrlKey || tl) {
            let offset = event.originalEvent.offsetX
            let diff1 = (offset / (this.canvas.width / dpr - 1)) * diff
            let diff2 = diff - diff1
            this.range[0] -= diff1
            this.range[1] += diff2
        } else {
            this.range[0] -= diff
        }

        if (tl) {
            let offset = event.originalEvent.offsetY
            let diff1 = (offset / (this.canvas.height / dpr - 1)) * 2
            let diff2 = 2 - diff1
            let z = diff / (this.range[1] - this.range[0])
            //rezoom_range(z, diff_x, diff_y)
            // TODO: ?implement
            this.events.emit('rezoom-range', {
                gridId: this.gridId,
                z,
                diff1,
                diff2
            })
        }
        this.changeRange()
    }

    mousedrag(x: number, y: number, deferChange = false): boolean {
        if (this.meta.scrollLock) return false

        let drug = this.drug!
        drug.dx = drug.x - x
        let dt = (drug.t * drug.dx) / this.layout.width
        let d$ = this.layout.$hi - this.layout.$lo
        d$ *= (this.drug!.y - y) / this.layout.height
        let offset = this.drug!.o + d$
        let ls = this.layout.scaleSpecs.log

        var range: number[] | undefined
        if (ls && this.drug!.y_r) {
            let dy = this.drug!.y - y
            range = this.drug!.y_r.slice()
            range[0] = math.exp((0 - this.drug!.B + dy) / this.layout.A)
            range[1] = math.exp((this.layout.height - this.drug!.B + dy) / this.layout.A)
        }

        let scaleId = this.layout.scaleIndex
        let yTransform = this.meta.getYtransform(this.gridId, scaleId)
        if (this.drug!.y_r && yTransform && !yTransform.auto) {
            this.events.emit('sidebar-transform', {
                gridId: this.gridId,
                scaleId: scaleId,
                range: ls
                    ? range || this.drug!.y_r
                    : [this.drug!.y_r[0] - offset, this.drug!.y_r[1] - offset]
            })
        }

        this.range[0] = this.drug!.r[0] + dt
        this.range[1] = this.drug!.r[1] + dt

        if (!deferChange) this.changeRange()
        return true
    }

    pinchZoom(scale: number, deferChange = false): boolean {
        if (this.meta.scrollLock) return false

        let data = this.hub.mainOv.dataSubset

        if (scale > 1 && data.length <= this.MIN_ZOOM) return false
        if (scale < 1 && data.length > this.MAX_ZOOM) return false

        this.pinch!.scale = scale
        let t = this.pinch!.t
        let nt = (t * 1) / scale

        this.range[0] = this.pinch!.r[0] - (nt - t) * 0.5
        this.range[1] = this.pinch!.r[1] + (nt - t) * 0.5

        if (!deferChange) this.changeRange()
        return true
    }

    trackpadScroll(event: any, deferChange = false): void {
        if (this.meta.scrollLock) return

        let dt = this.range[1] - this.range[0]

        this.range[0] += event.deltaX * dt * 0.011
        this.range[1] += event.deltaX * dt * 0.011

        if (!deferChange) this.changeRange()
    }

    changeRange(): void {
        // TODO: better way to limit the view. Problem:
        // when you are at the dead end of the data,
        // and keep scrolling,
        // the chart continues to scale down a little.
        // Solution: I don't know yet

        let data = this.hub.mainOv.data
        if (!this.range.length || data.length < 2) return

        let l = data.length - 1
        let range = this.range
        // The layout still has the old mode until a recalculation ends
        const ti = (i: number) => (this.hub.indexBased ? i : data[i][0])

        range[0] = Utils.clamp(range[0], -Infinity, ti(l) - this.interval * 5.5)

        range[1] = Utils.clamp(range[1], ti(0) + this.interval * 5.5, Infinity)

        this.events.emit('range-changed', range)
    }

    // Propagate mouse event to overlays
    propagate(name: string, event: any): void {
        if (this.disposed) return
        this.events.emitSpec(this.gridUpdId, 'propagate', {
            name,
            event
        })
    }

    private defer(callback: () => void): void {
        if (this.disposed) return
        const timer = setTimeout(() => {
            this.timers.delete(timer)
            if (!this.disposed) callback()
        })
        this.timers.add(timer)
    }

    private setCursorLocked(locked: boolean): void {
        this.cursorLocked = locked
        this.events.emit('cursor-locked', locked)
    }

    destroy(): void {
        if (this.disposed) return
        this.disposed = true
        if (this.cursorLocked) this.setCursorLocked(false)
        this.setupGeneration++
        this.fade?.stop()
        this.fade = undefined
        for (const timer of this.timers) clearTimeout(timer)
        this.timers.clear()
        if (this.touchRafId !== null) {
            cancelAnimationFrame(this.touchRafId)
            this.touchRafId = null
        }
        this.pendingPan = undefined
        this.pendingPinchScale = undefined
        this.drug = null
        this.pinch = null
        if (this.mc) this.mc.destroy()
        if (this.hm) this.hm.unwheel()
        this.mc = undefined
        this.hm = undefined
        if (typeof this.canvas?.removeEventListener === 'function') {
            const rm = this.canvas.removeEventListener.bind(this.canvas)
            rm('gesturestart', this.gesturestart)
            rm('gesturechange', this.gesturechange)
            rm('gestureend', this.gestureend)
            this.mouseEvents('removeEventListener')
        }
    }
}
