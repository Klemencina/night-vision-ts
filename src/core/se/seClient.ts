// Client-side api for Script Engine. Emits/listens to se events

import { candlePrecision } from '../candleData'
import { HistorySnapshot, type PackedRows } from './rowTransfer'
import type { Overlay, Pane } from '../dataHub'
import type { OverlayUpdate } from './script_engine'

interface Chart {
    ww: WebWork | null
    range?: any
    update: (type?: string, opts?: any) => void
}

interface WebWork {
    revision?: number
    onevent: (e: any) => void
    exec: (type: string, data: any) => Promise<any>
}

// These built-ins only read OHLCV and their own props, and write to pane.self.
// Review new scripts for shared series, cross-pane output and dependencies first.
const independent = new Set([
    'ALMA', 'ATR', 'ATRp', 'BB', 'BBW', 'CCI', 'CMO', 'COG', 'DMI', 'EMA', 'HMA',
    'Ichimoku', 'KC', 'KCW', 'MACD', 'MOM', 'Ribbon', 'ROC', 'RSI', 'SAR', 'SMA',
    'Stoch', 'SWMA', 'TSI', 'VWMA', 'WilliamsR'
])

// Use JSON keys only for plain options that round-trip without coercion.
function simpleOptions(options?: Record<string, unknown>): boolean {
    const scalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'boolean' ||
        typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)
    return !!options && Object.getPrototypeOf(options) === Object.prototype &&
        Object.values(options).every(v => scalar(v) || Array.isArray(v) && Array.from(v).every(scalar))
}

function validId(id?: string): id is string {
    return typeof id === 'string' && id.length > 0 && !(id in Object.prototype)
}

function scriptKeys(panes: Pane[]): Map<string, string> | undefined {
    const keys = new Map<string, string>()
    const ids = new Set<string>()
    for (const pane of panes) {
        if (!validId(pane.uuid) || ids.has(pane.uuid)) return
        ids.add(pane.uuid)
        for (const script of pane.scripts || []) {
            const { uuid, type, props, settings } = script
            if (!validId(uuid) || keys.has(uuid) || !type ||
                !independent.has(type) || 'overlay' in script) return
            if (!simpleOptions(props) || !simpleOptions(settings)) return
            keys.set(uuid, JSON.stringify([pane.uuid, type, props, settings]))
        }
    }
    return keys
}

// A restored layout can replace every pane object, even when it describes
// the same scripts. Only reuse across mounts with the same ordered producers.
function scriptLayout(panes: Pane[]): string {
    return JSON.stringify(panes.map(pane => [
        pane.uuid, pane.scripts?.map(s => [s.uuid, s.type, s.settings?.execOrder ?? 1])
    ]))
}

interface EditBase {
    layout: string
    indexBased: boolean
    revision: number
    main: string
    tf: number
    history: HistorySnapshot
    precision: number
    keys: Map<string, string>
    rows: Map<string, number[][]>
}

class SeClient {
    chart: Chart
    ww: WebWork | null
    hub: any
    scan: any
    state: any
    private editBase?: EditBase
    private retainedRows?: EditBase['rows']
    private deferredUpload = false
    private uploadsInFlight = 0

    constructor(id: string, chart: Chart) {
        this.chart = chart
        this.ww = chart?.ww || null
        if (this.ww) {
            this.ww.onevent = this.onEvent.bind(this)
        }
    }

    setRefs(hub: any, scan: any): void {
        this.hub = hub
        this.scan = scan
    }

    onEvent(e: any): void {
        switch (e.data?.type) {
            case 'overlay-data':
                if (this.retainedRows) {
                    for (const pane of e.data.data) {
                        for (const ov of pane.overlays) {
                            if (ov.data === null) ov.data = this.retainedRows.get(ov.uuid)
                        }
                    }
                }
                this.onOverlayData(e.data.data)
                break
            case 'engine-state':
                this.onEngineState(e.data.data)
                break
        }
    }

    async uploadData(): Promise<void> {
        await this.sendData(false)
    }

    private async sendData(defer: boolean, snapshot = false): Promise<PackedRows | undefined> {
        if (!this.hub) return
        const ohlcv = this.hub.mainOv?.data || []
        let range: any
        try {
            range = this.chart?.range ?? this.scan?.defaultRange?.() ?? []
        } catch (_) {
            range = this.scan?.defaultRange?.() ?? []
        }
        if (!range?.length) {
            let main = ohlcv
            if (!main.length) {
                range = []
            } else if (this.hub?.data?.indexBased) {
                range = [0, main.length - 1]
            } else {
                range = [main[0][0], main[main.length - 1][0]]
            }
        }
        if (!this.ww) return
        this.uploadsInFlight++
        try {
            const result = await this.ww.exec('upload-data', {
                ...(snapshot && { snapshot }),
                meta: { range, tf: this.scan.tf },
                // Clear any previous worker history when the last indicator is removed.
                dss: { ohlcv: defer ? [] : ohlcv }
            })
            this.deferredUpload = defer
            return result?.history
        } finally {
            this.uploadsInFlight--
        }
    }

    async updateData(): Promise<void> {
        if (!this.hub?.mainOv?.data) return
        const base = this.editBase
        this.editBase = undefined
        let ohlcv = this.hub.mainOv.data
        if (!this.ww) return
        const changes = new Map<Overlay, number>([[this.hub.mainOv, Math.max(0, ohlcv.length - 2)]])
        // The worker has already received a snapshot once an upload starts.
        // Queue ticks behind it even before the acknowledgement arrives.
        if (this.deferredUpload && !this.uploadsInFlight) {
            this.chart.update('data', { changes })
            return
        }
        const candles = ohlcv.slice(-2)
        // Capture exactly what we send, before callers can mutate the rows.
        const reuse = base && base.revision === this.ww.revision && base.history.update(candles)
        const data: Record<string, OverlayUpdate> = await this.ww.exec('update-data', { ohlcv: candles })
        for (var ov of this.hub.allOverlays()) {
            const update = data[ov.uuid]
            if (!update) continue
            // The edit base holds these same arrays, so it sees the live rows too.
            ov.data.length = update.start
            for (const row of update.data) ov.data.push(row)
            changes.set(ov, update.start)
        }
        if (reuse && this.ww.revision === base.revision + 1) {
            base.revision = this.ww.revision
            this.editBase = base
        }
        // Visible subsets keep row references, including the previous live row.
        this.chart.update('data', { changes })
    }

    private scriptList() {
        return this.hub.panes().map((x: Pane) => ({
            id: x.id,
            uuid: x.uuid,
            scripts: x.scripts
        }))
    }

    async execScripts(): Promise<void> {
        const list = this.scriptList()
        if (this.ww) {
            // Direct execScripts() calls can add an indicator after local-only ticks.
            if (this.deferredUpload && list.some((pane: Pane) => pane.scripts?.length)) {
                await this.uploadData()
            }
            await this.ww.exec('exec-all-scripts', list)
        }
    }

    async uploadAndExec(edit: boolean | 'mount' = false): Promise<void> {
        const base = this.editBase
        this.editBase = undefined
        const hasScripts = this.hub?.panes().some((pane: Pane) => pane.scripts?.length)
        if (!hasScripts && this.deferredUpload && !this.uploadsInFlight && this.state?.scripts === 0) {
            // An empty worker would send the same empty overlay list again.
            this.onOverlayData([])
            return
        }
        const ww = this.ww
        const main = this.hub?.mainOv
        const tf = this.scan?.tf
        const indexBased = this.hub?.indexBased
        const revision = ww?.revision
        let keys = hasScripts && main?.uuid && HistorySnapshot.fits(main.data)
            ? scriptKeys(this.hub.panes()) : undefined
        const precision = keys ? candlePrecision(main.data) : 0
        let history: HistorySnapshot | undefined
        let layout = keys ? scriptLayout(this.hub.panes()) : undefined
        let commands = 2
        if (edit && ww && keys && base && base.revision === revision &&
            base.main === main.uuid && base.tf === tf && base.indexBased === indexBased &&
            (edit !== 'mount' || base.layout === layout) &&
            base.history.matches(main.data)) {
            commands = 1
            history = base.history
            const keep: string[] = []
            for (const [id, key] of keys) {
                if (base.precision === precision && base.keys.get(id) === key) keep.push(id)
            }
            this.retainedRows = base.rows
            try {
                await ww.exec('edit-scripts', { panes: this.scriptList(), keep })
            } finally {
                this.retainedRows = undefined
            }
        } else {
            const packed = await this.sendData(!hasScripts, !!keys)
            if (packed) history = new HistorySnapshot(packed)
            // Definitions can change while the upload is pending.
            if (history) {
                keys = scriptKeys(this.hub.panes())
                layout = keys ? scriptLayout(this.hub.panes()) : undefined
            }
            await this.execScripts()
        }
        // Every command advances the transport revision, including direct calls,
        // script uploads and ticks queued while a calculation is in flight.
        if (history && keys && layout && revision !== undefined && ww?.revision === revision + commands) {
            const rows = new Map<string, number[][]>()
            for (const ov of this.hub.allOverlays()) {
                if (ov.prod) rows.set(ov.uuid, ov.data)
            }
            this.editBase = {
                revision: ww.revision, main: main.uuid, tf, indexBased, layout, history, precision, keys, rows
            }
        }
    }

    replaceOverlays(data: any[]): void {
        for (var pane of this.hub.panes()) {
            pane.overlays = pane.overlays.filter((x: any) => !x.prod)
            let p = data.find(x => x.uuid === pane.uuid)
            if (p?.overlays) {
                pane.overlays.push(...p.overlays)
            }
        }
        let range: any
        try {
            range = this.chart?.range ?? this.scan?.defaultRange?.() ?? []
        } catch (_) {
            range = this.scan?.defaultRange?.() ?? []
        }
        if (!range?.length && this.hub?.mainOv?.data?.length) {
            let main = this.hub.mainOv.data
            if (this.hub?.data?.indexBased) {
                range = [0, main.length - 1]
            } else {
                range = [main[0][0], main[main.length - 1][0]]
            }
        }
        this.scan?.calcIndexOffsets()
        this.hub.calcSubset(range || [])
        this.chart.update()
        // Force grid remake so indicator panes (e.g. RSI) render script-produced overlays
        this.hub.events.emit('remake-grid')
    }

    updateOverlays(data: any[]): void {
        for (var pane of this.hub.panes()) {
            let p = data.find(x => x.uuid === pane.uuid)
            if (p?.overlays) {
                let ovs = pane.overlays.filter((x: any) => x.prod)
                let incoming = p.overlays.filter((x: any) => x.prod)
                for (var i = 0; i < ovs.length; i++) {
                    let dst = ovs[i]
                    let src = incoming[i]
                    if (dst && src) {
                        dst.name = src.name
                        dst.data = src.data
                        dst.uuid = src.uuid
                        dst.prod = src.prod
                        if (dst.props && src.props) {
                            Object.assign(dst.props, src.props)
                        } else if (src.props) {
                            dst.props = src.props
                        }
                        if (dst.settings && src.settings) {
                            Object.assign(dst.settings, src.settings)
                        } else if (src.settings) {
                            dst.settings = src.settings
                        }
                    }
                }
            }
        }
        this.chart.update('data', { updateHash: true })
    }

    onOverlayData(data: any[]): void {
        const sameDisposition = this.hub.panes().every((pane: any) => {
            const current = pane.overlays.filter((ov: any) => ov.prod)
            const incoming = (data.find(x => x.uuid === pane.uuid)?.overlays || [])
                .filter((ov: any) => ov.prod)
            return current.length === incoming.length && current.every((ov: any, i: number) =>
                ov.prod === incoming[i].prod && ov.type === incoming[i].type
            )
        })

        if (sameDisposition) {
            this.updateOverlays(data)
        } else {
            this.replaceOverlays(data)
        }
    }

    onEngineState(data: any): void {
        this.state = Object.assign(this.state || {}, data)
    }

    async updateScriptProps(delta: { [uuid: string]: { [key: string]: any } }): Promise<void> {
        if (!this.ww) return
        await this.ww.exec('exec-sel', delta)
    }
}

let instances: { [id: string]: SeClient } = Object.create(null)

function instance(id: string, chart?: Chart): SeClient {
    if (!instances[id]) {
        instances[id] = new SeClient(id, chart!)
    } else if (chart) {
        instances[id].chart = chart
        instances[id].ww = chart.ww
        if (instances[id].ww) {
            instances[id].ww.onevent = instances[id].onEvent.bind(instances[id])
        }
    }
    return instances[id]
}

function release(id: string): void {
    delete instances[id]
}

export { SeClient, instance, release }
export default { instance, release }
