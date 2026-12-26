// Data meta-analysis (detects starting range, interval, etc)
// + tracks changes in the pane/overlay order

import Utils, { scanIndexOffset, type IndexScan } from '../stuff/utils'
import DataHub, { changedSources } from './dataHub'
import type { Overlay } from './dataHub'

class DataScanner {
    props: any
    hub: any
    all: any[]
    main: any[]
    tf: number
    interval: number
    ibMode: boolean
    panesHash: string
    private inferredOffsets = new WeakMap<object, number>()
    private scans = new Map<Overlay, { main: any[], data: any[], state: IndexScan }>()

    constructor() {
        this.props = null
        this.hub = null
        this.all = []
        this.main = []
        this.tf = 0
        this.interval = 0
        this.ibMode = false
        this.panesHash = ''
    }

    init(props: any): number {
        this.props = props
        this.hub = DataHub.instance(props.id)
        return this.detectInterval()
    }

    detectInterval(): number {
        const panes = this.hub?.data?.panes
        if (!panes?.length) {
            this.all = []
            this.main = []
            this.tf = 0
            this.interval = 0
            this.ibMode = false
            return 0
        }

        this.all = Utils.allOverlays(panes)
        if (this.all.filter((x: any) => x.main).length > 1) {
            console.warn(`Two or more overlays with flagged as 'main'`)
        }
        let mainOv = this.all.find((x: any) => x.main) || this.all[0]
        mainOv = mainOv || {}
        this.main = mainOv.data || []
        let userTf = (mainOv.settings || {}).timeFrame
        if (userTf !== undefined) {
            this.tf = Utils.parseTf(userTf) || 0
        } else {
            this.tf = Utils.detectTimeframe(this.main)
        }
        this.interval = this.hub.data.indexBased ? 1 : this.tf
        this.ibMode = this.hub.data.indexBased

        return this.interval
    }

    getTimeframe(): number {
        return this.tf ?? 0
    }

    defaultRange(): number[] {
        if (!this.main?.length) return []

        const dl = this.props.config.DEFAULT_LEN
        const ml = this.props.config.MINIMUM_LEN + 0.5
        const l = this.main.length - 1

        if (!this.hub?.data?.indexBased && this.main.length < 2 &&
            (!Number.isFinite(this.tf) || this.tf <= 0)) return []
        if (this.main.length <= dl) {
            var s = 0,
                d = ml
        } else {
            s = l - dl
            d = 0.5
        }
        if (!this.hub?.data?.indexBased) {
            return [this.main[s][0] - this.interval * d, this.main[l][0] + this.interval * ml]
        } else {
            return [s - this.interval * d, l + this.interval * ml]
        }
    }

    calcIndexOffsets(changes?: ReadonlyMap<Overlay, number>): void {
        if (!this.hub?.data?.indexBased) {
            this.scans.clear()
            return
        }
        const previous = this.scans
        this.scans = new Map()
        this.all = Utils.allOverlays(this.hub.data.panes)
        const mainOv = this.all.find((ov: any) => ov.main) || this.all[0]
        this.main = mainOv?.data || []
        const sources = changedSources(changes)
        for (const ov of this.all) {
            const inferred = this.inferredOffsets.get(ov)
            if (ov.indexOffset != null && ov.indexOffset !== inferred) {
                this.inferredOffsets.delete(ov)
                continue
            }
            let offset = 0
            if (ov.data && ov.data !== this.main) {
                const data = ov.data
                const cached = previous.get(ov)
                // A plain update('data') can follow arbitrary in-place edits.
                // Both cursor rows must be intact because a match peeks ahead.
                const resume = sources && cached?.main === this.main && cached.data === data &&
                    cached.state.i < (sources.get(this.main) ?? this.main.length) &&
                    cached.state.j < (sources.get(data) ?? data.length)
                    ? cached.state : undefined
                offset = scanIndexOffset(this.main, data, resume, state => {
                    this.scans.set(ov, { main: this.main, data, state })
                })
            }
            ov.indexOffset = offset
            this.inferredOffsets.set(ov, offset)
        }
    }

    copyInferredIndexOffset(source: Overlay, copy: Overlay): void {
        const inferred = this.inferredOffsets.get(source)
        if (inferred !== undefined && source.indexOffset === inferred) {
            this.inferredOffsets.set(copy, inferred)
        }
    }

    calcPanesHash(): string {
        let hash = ''
        for (var pane of this.hub?.data?.panes || []) {
            hash += pane.uuid
            for (var ov of pane.overlays || []) {
                hash += ov.uuid
            }
        }
        return hash
    }

    panesChanged(): boolean {
        let hash = this.calcPanesHash()
        return hash !== this.panesHash
    }

    updatePanesHash(): void {
        this.panesHash = this.calcPanesHash()
    }
}

let instances: { [id: string]: DataScanner } = Object.create(null)

function instance(id: string): DataScanner {
    if (!instances[id]) {
        instances[id] = new DataScanner()
    }
    return instances[id]
}

function release(id: string): void {
    delete instances[id]
}

export { DataScanner, instance, release }
export default { instance, release }
