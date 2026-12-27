// Client-side api for Script Engine. Emits/listens to se events

import { candlePrecision } from '../candleData'
import { packRows } from './rowTransfer'
import type { Overlay, Pane } from '../dataHub'
import type { PropMeta } from '../navy/parserInd'
import type { OverlayUpdate } from './script_engine'

interface Chart {
    scriptHub?: { iScripts: Record<string, { propsMeta?: PropMeta[] }> }
    ww: WebWork | null
    config?: { CANDLES_FIRST?: boolean }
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
function simpleOptions(options: unknown, settings = false): boolean {
    const scalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'boolean' ||
        typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)
    if (!options || typeof options !== 'object' || Object.getPrototypeOf(options) !== Object.prototype ||
        'toJSON' in options) return false
    return Object.entries(options).every(([key, value]) => {
        if (scalar(value)) return true
        if (Array.isArray(value)) return !('toJSON' in value) && Array.from(value).every(scalar)
        // The settings dialog saves one copy of the script props here.
        return settings && key === 'indicatorProps' && simpleOptions(value)
    })
}

function validId(id?: string): id is string {
    return typeof id === 'string' && id.length > 0 && !(id in Object.prototype)
}

// A retained series keeps its previous buffer length. Coerced or fractional
// indices can then produce different values or errors from a fresh run.
function safeLookbacks(meta: PropMeta[], props: Record<string, any>, bars: number): boolean {
    return meta.every(({ name, type, def }) => {
        if (!(name in props)) return true
        const value = props[name]
        if (type === 'number') return Number.isFinite(value)
        // Stoch declares its periods with numeric defaults and no explicit type.
        if (type !== 'integer' && !(type === 'string' && typeof def === 'number')) return true
        if (!Number.isSafeInteger(value)) return false
        if (name === 'prec') return value >= 0 && value <= 100
        return name === 'zIndex' || value > 0 && value <= bars
    })
}

function scriptKeys(panes: Pane[], hub: Chart['scriptHub'], bars: number): Map<string, string> | undefined {
    const keys = new Map<string, string>()
    const ids = new Set<string>()
    for (const pane of panes) {
        if (!validId(pane.uuid) || ids.has(pane.uuid)) return
        ids.add(pane.uuid)
        for (const script of pane.scripts || []) {
            const { uuid, type, props, settings } = script
            if (!validId(uuid) || keys.has(uuid) || !type ||
                !independent.has(type) || 'overlay' in script) return
            if (!simpleOptions(props) || !simpleOptions(settings, true)) return
            const meta = hub?.iScripts[type]?.propsMeta
            if (!props || !meta?.length || !safeLookbacks(meta, props, bars)) return
            keys.set(uuid, JSON.stringify([pane.uuid, type, props, settings]))
        }
    }
    return keys
}

interface EditBase {
    revision: number
    main: string
    tf: number
    precision: number
    layout: string
    first: number[]
    keys: Map<string, string>
    rows: Map<string, number[][]>
}

// Full uploads can invalidate old indicator rows. Incremental updates bypass
// this hook and keep their rows for the worker to patch.
export const onFullUpload = new WeakMap<SeClient, () => { replace: boolean; paint: () => void }>()

class SeClient {
    chart: Chart
    ww: WebWork | null
    hub: any
    scan: any
    state: any
    private editBase?: EditBase
    private retainedRows?: EditBase['rows']
    // A failed replacement leaves no indicator history to patch on the next tick.
    private retryScripts = false
    private replacement = 0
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
                this.editBase = undefined
                // Worker commands run in order. Results before the latest upload
                // acknowledgement still belong to the previous history.
                if (this.chart.config?.CANDLES_FIRST === true && this.uploadsInFlight && onFullUpload.has(this)) break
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

    private async sendData(defer: boolean): Promise<boolean | undefined> {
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
                meta: { range, tf: this.scan.tf },
                // Clear any previous worker history when the last indicator is removed.
                dss: { ohlcv: defer ? [] : ohlcv }
            })
            this.deferredUpload = defer
            return result?.editable
        } finally {
            this.uploadsInFlight--
        }
    }

    async updateData(candleBacklog?: { pending: number, candlesOnly: boolean }): Promise<void> {
        if (!this.hub?.mainOv?.data) return
        const preview = this.chart.config?.CANDLES_FIRST === true
        if (preview && this.retryScripts) {
            // Retry a failed replacement once. A persistent failure must not
            // turn every subsequent tick into another history upload.
            this.retryScripts = false
            return this.uploadAndExec()
        }
        const base = this.editBase
        this.editBase = undefined
        let ohlcv = this.hub.mainOv.data
        if (!this.ww) return
        const changes = new Map<Overlay, number>([[this.hub.mainOv, Math.max(0, ohlcv.length - 2)]])
        const options = candleBacklog ? { changes, candleBacklog } : { changes }
        // The worker has already received a snapshot once an upload starts.
        // Queue ticks behind it even before the acknowledgement arrives.
        if (this.deferredUpload && !this.uploadsInFlight) {
            this.chart.update('data', options)
            return
        }
        const reuse = base && base.revision === this.ww.revision
        const pending = reuse ? new Set(base.rows.keys()) : undefined
        const replacement = this.replacement
        const data: Record<string, OverlayUpdate> = await this.ww.exec('update-data', { ohlcv: ohlcv.slice(-2) })
        if (preview && replacement !== this.replacement) return
        for (var ov of this.hub.allOverlays()) {
            const update = data[ov.uuid]
            // A replacement clears the rows this reply continues. Its own run
            // already includes the candle.
            if (!update || (preview && onFullUpload.has(this) && update.start > ov.data.length)) continue
            // A hidden pane or a replaced array can leave cached rows behind.
            if (reuse && base.rows.get(ov.uuid) === ov.data) pending?.delete(ov.uuid)
            ov.data.length = update.start
            for (const row of update.data) ov.data.push(row)
            changes.set(ov, update.start)
        }
        if (reuse && pending?.size === 0 && this.ww.revision === base.revision + 1) {
            base.revision = this.ww.revision
            this.editBase = base
        }
        // Visible subsets keep row references, including the previous live row.
        this.chart.update('data', options)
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

    private outputsMatch(base: EditBase): boolean {
        // Fresh chart.data objects often omit generated overlays. If any
        // remain, every one must still own the array updated by live ticks.
        const pending = new Set(base.rows.keys())
        for (const ov of this.hub.allOverlays()) {
            if (!ov.prod) continue
            if (!pending.delete(ov.uuid) || base.rows.get(ov.uuid) !== ov.data) return false
        }
        return pending.size === 0 || pending.size === base.rows.size
    }

    async uploadAndExec(edit: boolean | 'batch' = false): Promise<void> {
        const base = this.editBase
        this.editBase = undefined
        const hasScripts = this.hub?.panes().some((pane: Pane) => pane.scripts?.length)
        const enabled = this.chart.config?.CANDLES_FIRST === true
        if (enabled) this.retryScripts = false
        if (!hasScripts && this.deferredUpload && !this.uploadsInFlight && this.state?.scripts === 0) {
            // An empty worker would send the same empty overlay list again.
            this.onOverlayData([])
            return
        }
        const ww = this.ww
        const main = this.hub?.mainOv
        const tf = this.scan?.tf
        const revision = ww?.revision
        let keys = hasScripts && main?.uuid && main.data?.length >= 2
            ? scriptKeys(this.hub.panes(), this.chart.scriptHub, main.data.length) : undefined
        const precision = keys ? candlePrecision(main.data) : 0
        // A new chart.data object can omit all generated overlays. Reattach
        // their results only to the same producers, panes and drawing order.
        const readLayout = (scripts: Map<string, string>) => JSON.stringify([
            this.hub.indexBased, this.hub.mainOv?.type, this.hub.panes().map((pane: Pane) => pane.uuid), [...scripts.keys()]
        ])
        const layout = keys && readLayout(keys)
        const first = keys && Array.isArray(main.data[0]) ? main.data[0].slice(0, 6) : []
        const keep: string[] = []
        if (keys && base) {
            for (const [id, key] of keys) {
                if (base.keys.get(id) === key) keep.push(id)
            }
        }
        // Skip packing on an obvious symbol switch. The worker still checks
        // the entire prefix by value before changing any script state.
        const sameSeries = edit !== true && base && keys && base.layout === layout && keep.length === keys.size &&
            (main.type === 'Candles' || main.type === 'CandlesPlus') &&
            base.first.every((v, i) => Object.is(v, first[i])) && this.outputsMatch(base)
        // Batches with the same scripts and layout keep the tail path above.
        const fresh = edit === 'batch' && !!base && !!keys && keep.length > 0 &&
            (base.layout !== layout || keep.length < keys.size)
        const selective = edit === true || fresh
        const history = ww && keys && base && base.revision === revision &&
            base.tf === tf && base.precision === precision && (selective ? base.main === main.uuid : sameSeries) &&
            packRows(main.data, 1)
        if (history && base && !selective && ww) {
            const result = await ww.exec('update-data', { history, keep, outputs: [...base.rows.keys()] })
            if (!result?.applied) return this.uploadAndExec()
        } else if (history && base && keys && ww) {
            if (!fresh) this.retainedRows = base.rows
            try {
                const result = await ww.exec('edit-scripts', {
                    panes: this.scriptList(), keep, history, fresh, outputs: [...base.rows.keys()]
                })
                // The worker refused before touching any environment, or a batch
                // failed and needs the original full run. Re-read the chart in
                // case it changed while the request was pending.
                if (!result?.applied) return this.uploadAndExec()
            } finally {
                this.retainedRows = undefined
            }
        } else {
            const prepare = enabled && hasScripts && onFullUpload.get(this)
            const prepared = prepare ? prepare() : undefined
            if (prepared?.replace) this.replacement++
            try {
                const editable = await this.sendData(!hasScripts)
                // The worker receives candles before it receives the script list.
                // Never pair a pre-upload layout with a different execution order.
                keys = editable && keys ? scriptKeys(this.hub.panes(), this.chart.scriptHub, main.data.length) : undefined
                if (keys && readLayout(keys) !== layout) keys = undefined
                // Dispatch first so painting cannot hold up the worker.
                const execution = this.execScripts()
                if (prepared && prepare === onFullUpload.get(this)) {
                    try {
                        prepared.paint()
                    } catch (error) {
                        console.warn('[NightVision] Early candle draw failed', error)
                    }
                }
                await execution
            } catch (error) {
                if (prepared?.replace && prepare === onFullUpload.get(this)) this.retryScripts = true
                throw error
            }
        }
        // Every state change advances the transport revision, including direct calls,
        // script uploads and ticks queued while a calculation is in flight.
        if (keys && layout && revision !== undefined && ww?.revision === revision + (history ? 1 : 2)) {
            const rows = new Map<string, number[][]>()
            for (const ov of this.hub.allOverlays()) {
                if (ov.prod) rows.set(ov.uuid, ov.data)
            }
            this.editBase = { revision: ww.revision, main: main.uuid, tf, precision, keys, rows, layout, first }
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
