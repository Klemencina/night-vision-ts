// Data container (original plus subset data)
// + Completes the structure to a full state
// + Implements various update operations.

import Utils from '../stuff/utils'
import Events, { EventHandler } from './events'
import SeClient, { SeClient as SeClientType } from './se/seClient'
import DataView$ from './dataView'

interface Overlay {
    /** UUID of the indicator that generated this overlay. */
    prod?: string
    name?: string
    id?: number
    main?: boolean
    data?: any[]
    dataView?: any
    dataSubset?: any[]
    dataExt?: Record<string, any>
    settings?: Record<string, any>
    props?: Record<string, any>
    uuid?: string
    type?: string
    indexOffset?: number
}

export function changedSources(changes?: ReadonlyMap<Overlay, number>): Map<any[], number> | undefined {
    // Candles and volume can share one source array. A replacement row must
    // reach every visible view of that array, including unlisted overlays.
    if (!changes) return
    const sources = new Map<any[], number>()
    for (const [overlay, start] of changes) {
        if (overlay.data) sources.set(overlay.data,
            Math.min(start, sources.get(overlay.data) ?? start))
    }
    return sources
}

interface Script {
    type?: string
    name?: string
    id?: number
    settings?: Record<string, any>
    props?: Record<string, any>
    uuid?: string
}

interface Pane {
    id?: number
    overlays?: Overlay[]
    scripts?: Script[]
    settings?: Record<string, any>
    uuid?: string
}

interface NormalizedPane extends Pane {
    overlays: Overlay[]
    settings: Record<string, any>
    uuid: string
}

interface Data {
    panes?: Pane[]
    indexBased?: boolean
}

interface ScaleIndexEvent {
    paneId: number
    index: string
    sideIdxs: string[]
}

interface DisplayOvEvent {
    paneId: number
    ovId: number
    flag: boolean
}

interface SubsetState {
    range: [number, number]
    indexBased: boolean
    offset: number
}

class DataHub {
    events: ReturnType<typeof Events.instance>
    se: SeClientType
    data!: Data
    indexBased!: boolean
    chart: NormalizedPane | null = null
    offchart: NormalizedPane[] | null = null
    mainOv: Overlay | null = null
    mainPaneId: number | null = null
    legendCollapsed: boolean
    private subsetStates = new WeakMap<Overlay, SubsetState>()

    constructor(nvId: string) {
        let events = Events.instance(nvId)
        let se = SeClient.instance(nvId)
        this.events = events
        this.se = se
        se.hub = this // Set a ref to the hub
        this.legendCollapsed = false

        // EVENT INTERFACE
        events.on('hub:set-scale-index', this.onScaleIndex.bind(this) as EventHandler)
        events.on('hub:display-overlay', this.onDisplayOv.bind(this) as EventHandler)
    }

    init(data: Data): void {
        // [API] All here are read-only

        // Data object
        this.data = data
        // Index based mode
        this.indexBased = data.indexBased ?? false
        this.subsetStates = new WeakMap()

        this.chart = null // Pane with the main overlay (main pane)
        this.offchart = null // All other panes
        this.mainOv = null // Main overlay ref
        this.mainPaneId = null // Mane pane id

        // Ensure all panes (including script-only panes) have uuid/overlays/settings
        // so panes() and worker execScripts include them before calcSubset runs
        for (var pane of this.data.panes || []) {
            pane.overlays = pane.overlays || []
            pane.settings = pane.settings || {}
            pane.uuid = pane.uuid || Utils.uuid3()
            pane.scripts = pane.scripts || []
        }
    }

    // Update data on 'range-changed'. Should apply
    // filters only (not updating the full structure)
    updateRange(range: [number, number], changes?: ReadonlyMap<Overlay, number>): void {
        const sources = changedSources(changes)
        for (var pane of this.data.panes || []) {
            for (var ov of pane.overlays || []) {
                this.updateSubset(ov, range, sources)
            }
        }
    }

    private updateSubset(ov: Overlay, range: [number, number], changes?: ReadonlyMap<any[], number>): void {
        const state = this.subsetStates.get(ov)
        const offset = ov.indexOffset ?? 0
        const previous = ov.dataView as DataView$ | undefined
        const subset = ov.dataSubset
        const reusable = changes && state && previous && subset && previous.src === ov.data &&
            state.range[0] === range[0] && state.range[1] === range[1] &&
            state.indexBased === this.indexBased && state.offset === offset
        const start = changes?.get(ov.data!)
        if (reusable && start === undefined) return

        const view = this.filter(ov.data!, range, offset) as DataView$
        if (reusable && start !== undefined && previous.i1 === view.i1) {
            // Streaming updates replace a known tail. Keep its visible prefix and
            // refresh row references before the data operation resolves.
            const first = Math.max(view.i1, Math.min(start, view.i1 + subset.length))
            subset.length = Math.max(0, view.length)
            for (let i = first; i <= view.i2; i++) subset[i - view.i1] = ov.data![i]
        } else {
            ov.dataSubset = view.makeSubset()
        }
        ov.dataView = view
        this.subsetStates.set(ov, { range: [range[0], range[1]], indexBased: this.indexBased, offset })
    }

    // Calculate visible data section
    // (& completes the main structure)
    // TODO: smarter algo of adding/removing panes. Uuids
    // should remain the same if pane still exists
    calcSubset(range: [number, number]): void {
        var paneId = 0
        for (var pane of this.data.panes || []) {
            pane.id = paneId++
            pane.overlays = pane.overlays || []
            pane.settings = pane.settings || {}
            var ovId = 0
            for (var ov of pane.overlays) {
                ov.id = ovId++
                ov.main = !!ov.main
                ov.data = ov.data || []
                this.updateSubset(ov, range)
                ov.dataExt = ov.dataExt || {}
                ov.settings = ov.settings || {}
                ov.props = ov.props || {}
                ov.uuid = ov.uuid || Utils.uuid3()
            }
            // Flag that pane is ready for rendering
            pane.uuid = pane.uuid || Utils.uuid3()
        }
    }

    // Load indicator scripts
    async loadScripts(exec: boolean = false): Promise<void> {
        for (var pane of this.data.panes || []) {
            var scriptId = 0
            pane.scripts = pane.scripts || []
            for (var s of pane.scripts) {
                s.id = scriptId++
                s.settings = s.settings || {}
                s.props = s.props || {}
                s.uuid = s.uuid || Utils.uuid3()
            }
        }
        if (exec) await this.se.uploadAndExec()
    }

    // Detect the main chart, define offcharts
    detectMain(): void {
        // TODO: remove duplicate code here & in dataScanner
        let all: any[] = Utils.allOverlays(this.data.panes as any)
        let mainOv = all.find((x: any) => x.main) || all[0]

        if (!all.length || !mainOv) return

        mainOv.main = true // If there is only one OV

        const panes = this.panes()
        this.chart = panes.find(pane => pane.overlays.some(overlay => overlay.main)) || null

        this.offchart = panes.filter(pane => pane !== this.chart)

        this.mainOv = mainOv
        this.mainPaneId = this.chart ? this.panes().indexOf(this.chart) : null

        // Remove all 'main' overlays except the first
        for (var ov of all) {
            if (ov !== mainOv) ov.main = false
        }
    }

    // [API] Create a subset of timeseries
    filter(data: any[], range: [number, number], offset: number = 0): any {
        let filter = this.indexBased ? Utils.fastFilterIB : Utils.fastFilter2
        var ix = filter(data, range[0] - offset, range[1] - offset)
        return new DataView$(data, ix[0]!, ix[1]!)
    }

    // [API] Get all active panes (with uuid)
    panes(): NormalizedPane[] {
        return (this.data.panes || []).filter(
            (pane): pane is NormalizedPane => Boolean(pane.uuid && pane.overlays && pane.settings)
        )
    }

    // [API] Get overlay ref by paneId & ovId
    overlay(paneId: number, ovId: number): Overlay | undefined {
        return this.panes()[paneId]?.overlays[ovId]
    }

    // [API] Get overlay data by paneId & ovId
    ovData(paneId: number, ovId: number): any[] | undefined {
        return this.panes()[paneId]?.overlays[ovId]?.data
    }

    // [API] Get overlay extra data by paneId & ovId
    ovDataExt(paneId: number, ovId: number): Record<string, any> | undefined {
        return this.panes()[paneId]?.overlays[ovId]?.dataExt
    }

    // [API] Get overlay data subset by paneId & ovId
    ovDataSubset(paneId: number, ovId: number): any[] | undefined {
        return this.panes()[paneId]?.overlays[ovId]?.dataSubset
    }

    // [API] Get All overlays
    allOverlays(type?: string): Overlay[] {
        let all: any[] = Utils.allOverlays(this.data.panes as any)
        return type ? all.filter((x: any) => x.type === type) : all
    }

    // Event handlers

    onScaleIndex(event: ScaleIndexEvent): void {
        let pane = this.panes()[event.paneId]
        if (!pane) return

        // Main scale index (that used for the grid)
        pane.settings.scaleIndex = event.index

        // Local left & right indices used to
        // display the correct Scale
        pane.settings.scaleSideIdxs = event.sideIdxs

        this.events.emitSpec('chart', 'update-layout')
    }

    onDisplayOv(event: DisplayOvEvent): void {
        let pane = this.panes()[event.paneId]
        if (!pane) return

        let ov = pane.overlays[event.ovId]
        if (!ov) return

        ov.settings!.display = event.flag

        // Legend-line id
        let llId = `${event.paneId}-${event.ovId}`

        this.events.emitSpec('chart', 'update-layout')
        this.events.emitSpec(`ll-${llId}`, 'update-ll')
    }
}

let instances: Record<string, DataHub> = Object.create(null)

function instance(id: string): DataHub {
    if (!instances[id]) {
        instances[id] = new DataHub(id)
    }
    return instances[id]
}

export type { Overlay, Script, Pane, NormalizedPane, Data }
function release(id: string): void {
    delete instances[id]
}

export { DataHub, instance, release }
export default { instance, release }
