
// Cursor object (crosshair)
// - grid magnet (cursor sticks to the t-axis values)
// - sets current cursor values (nearest data points)

import Utils from '../stuff/utils'
import math from '../stuff/math'

interface CursorMeta {
    scrollLock: boolean
}

interface Scale {
    A: number
    B: number
    scaleSpecs: {
        id: string
        log?: boolean
    }
}

interface Grid {
    scales: Record<string, Scale>
}

interface Layout {
    main: {
        time2x: (t: number) => number
        x2ti: (x: number) => number
    }
    grids: Grid[]
    indexBased: boolean
}

interface Overlay {
    main?: boolean
    dataSubset?: any[]
    data?: any[]
    indexOffset?: number
}

interface Pane {
    overlays: Overlay[]
}

interface Hub {
    chart: {
        id: number
    }
    mainOv: {
        id: number
    }
    panes: () => Pane[]
}

interface Props {
    interval: number
    range: number[]
}

interface CursorUpdate {
    x?: number
    y?: number
    visible?: boolean
    gridId?: number
    locked?: boolean
}

export default class Cursor {
    meta: CursorMeta
    // Keep the pointer position independent of the pixel used to draw the crosshair.
    pointerX?: number
    x?: number
    y?: number
    ti?: number
    time?: number
    visible?: boolean
    locked?: boolean
    gridId?: number
    values?: any[][]
    scales?: Record<string, number>

    constructor(meta: CursorMeta) {
        this.meta = meta
    }

    xSync(hub: Hub, layout: Layout, props: Props, update: CursorUpdate): this {

        if (update.visible === false) {
            this.hide()
            return this
        }

        const prevX = this.x
        Object.assign(this, update)

        if (this.locked && !this.meta.scrollLock && prevX !== undefined) {
            // Projecting the same pixel through time2x again would round it a second time.
            this.x = prevX
            this.yValues(layout)
            return this
        }

        this.pointerX = update.x ?? this.pointerX
        return this.refresh(hub, layout, props)
    }

    // A locked drag keeps its screen position as the range moves underneath it.
    refresh(hub: Hub, layout: Layout, props: Props, snap = true): this {
        const locked = this.locked && !this.meta.scrollLock
        if (locked) this.pointerX = this.x
        const x = this.pointerX
        if (x === undefined || !Number.isFinite(x)) return this.clearSelection()

        const position = layout.main.x2ti(x)
        if (!Number.isFinite(position)) return this.clearSelection()
        this.ti = position
        this.xValues(hub, layout, props)
        this.yValues(layout)
        if (locked) this.ti = position
        else if (snap) this.x = layout.main.time2x(this.ti)
        return this
    }

    xValues(hub: Hub, layout: Layout, props: Props): this {
        const ti = this.ti!
        this.values = hub.panes().map(pane => pane.overlays.map(ov => {
            if (layout.indexBased) {
                return Utils.nearestTsIb(ti, ov.data || [], ov.indexOffset ?? 0)[1]
            }
            return Utils.nearestTs(ti, ov.dataSubset || [], ov.main ? props.range : undefined)[1]
        }))
        this.quantizeTime(hub, layout, props)
        return this
    }

    clearSelection(): this {
        this.values = []
        this.ti = undefined
        this.time = undefined
        return this
    }

    // Calculate y-values for each scale
    yValues(layout: Layout): void {
        let gridId = this.gridId

        // Calculate y-value from y(px)
        if (!layout.grids[gridId!]) return

        this.scales = {}
        let grid = layout.grids[gridId!]

        for (var scale of Object.values(grid.scales)) {
            let $ = this.y2value(this.y!, scale)
            this.scales[scale.scaleSpecs.id] = $
        }
    }

    // The local time axis can show a grid step inside a gap between candles.
    quantizeTime(hub: Hub, layout: Layout, props: Props): void {
        const selected = this.getValue(hub.chart.id, hub.mainOv.id)?.[0]
        if (layout.indexBased) {
            this.ti = Math.round(this.ti!)
            this.time = selected
            return
        }

        const interval = props.interval
        if (selected !== undefined && Math.abs(selected - this.ti!) < interval / 2) {
            this.ti = selected
        } else if (Number.isFinite(interval) && interval > 0) {
            this.ti = Math.round(this.ti! / interval) * interval
        }
        this.time = this.ti
    }

    // Copy of the same function from layoutFn.js
    y2value(y: number, scale: Scale): number {
        let ls = scale.scaleSpecs.log
        if (ls) return math.exp((y - scale.B) / scale.A)
        return (y - scale.B) / scale.A
    }

    getValue(paneId: number, ovId: number): any {
        if (!this.values) return undefined
        let paneValues = this.values[paneId] || []
        return paneValues[ovId]
    }

    hide(): void {
        this.visible = false
        delete this.scales
        delete this.pointerX
        delete this.x
        delete this.y
        if (!this.locked) delete this.ti
    }
}
