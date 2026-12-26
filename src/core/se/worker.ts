// Web-worker

import se, { mergeDeltas } from './script_engine'
import Utils from '../../stuff/utils'
import * as u from './script_utils'
import { DatasetWW } from './dataset'
import { packRows, unpackRows } from './rowTransfer'

// Storage of indicators & overlays
;(self as any).scriptLib = {}

// Pane structure
;(self as any).paneStruct = []

interface WorkerMessage {
    ids?: string[]
    data: {
        type: string
        revision?: number
        id?: string
        data: any
    }
}

const pending: WorkerMessage[] = []
let processing = false

// Preserve command order while historical calculations yield to the event loop.
self.onmessage = (e: WorkerMessage) => {
    const command = { data: { ...e.data }, ids: e.data.id ? [e.data.id] : [] }
    const previous = pending[pending.length - 1]
    const type = command.data.type
    if (previous?.data.type === type && (type === 'exec-all-scripts' || type === 'exec-sel')) {
        previous.data.data = type === 'exec-sel'
            ? mergeDeltas([previous.data.data, command.data.data])
            : command.data.data
        previous.ids!.push(...command.ids)
    } else {
        pending.push(command)
    }
    void drain()
}

async function drain(): Promise<void> {
    if (processing) return
    processing = true
    try {
        while (pending.length) {
            const command = pending.shift()!
            try {
                await handleMessage(command)
            } catch (error) {
                const details = error instanceof Error
                    ? { name: error.name, message: error.message, stack: error.stack }
                    : { name: 'Error', message: String(error) }
                for (const id of command.ids || []) {
                    self.postMessage({ type: 'command-error', id, error: details })
                }
            }
        }
    } finally {
        processing = false
    }
}

function complete(e: WorkerMessage, type: string): void {
    for (const id of e.ids || []) self.postMessage({ type, id, data: {} })
}

// Only a successful upload followed by its calculation, or an accepted
// batch, can establish the next base. Consume it before any command can fail.
let uploaded: number | undefined
let calculated: number | undefined

async function handleMessage(e: WorkerMessage): Promise<void> {
    const upload = uploaded
    const base = calculated
    uploaded = calculated = undefined
    switch (e.data.type) {
        case 'upload-scripts':
            ;(self as any).scriptLib = e.data.data
            self.postMessage({ type: 'upload-scripts-done', id: e.data.id, data: {} })
            break
        case 'send-meta-info':
            se.tf = u.tf_from_str(e.data.data.tf)
            se.range = e.data.data.range
            complete(e, 'send-meta-info-done')
            break
        case 'upload-data': {
            se.tf = u.tf_from_str(e.data.data.meta.tf)
            se.range = e.data.data.meta.range
            for (var id in e.data.data.dss) {
                let data = e.data.data.dss[id]
                if (id === 'ohlcv' && data?.values instanceof Float64Array) data = unpackRows(data)
                se.data[id] = new DatasetWW(id, data) as any
            }
            se.recalc_size()
            // The engine now owns unpacked rows. Return the original buffer for
            // exact comparisons on edits without packing the chart data twice.
            const history = e.data.data.dss.ohlcv
            if (e.data.data.snapshot && history?.values instanceof Float64Array &&
                (self as any).scriptLib.builtinsOnly && !Object.keys(se.mods).length &&
                Object.keys(se.data).length === 1) {
                uploaded = e.data.revision
                self.postMessage({ type: 'data-uploaded', id: e.data.id, data: { history } },
                    { transfer: [history.values.buffer] })
            } else {
                se.send('data-uploaded', {}, e.data.id)
            }
            break
        }
        case 'exec-all-scripts':
            ;(self as any).paneStruct = e.data.data
            await se.exec_all()
            if (upload !== undefined && e.data.revision === upload + 1 && e.ids?.length === 1) {
                calculated = e.data.revision
            }
            complete(e, 'exec-all-scripts-done')
            break
        case 'update-data':
            if (e.data.data.batch) {
                const expected = e.data.data.batch
                const rows = se.data.ohlcv?.data as number[][] | undefined
                if (base === undefined || expected.revision !== base || e.data.revision !== base + 1 ||
                    !rows || rows.length !== expected.length || rows.at(-1)?.[0] !== expected.time ||
                    !se.shared || se.running) {
                    self.postMessage({ type: 'overlay-update', id: e.data.id, data: null })
                    break
                }
                se.update(e.data.data.ohlcv, e)
                calculated = e.data.revision
                break
            }
            DatasetWW.update_all(se, e.data.data)
            if (e.data.data.ohlcv) {
                se.update(e.data.data.ohlcv, e)
            } else {
                complete(e, 'update-data-done')
            }
            break
        case 'exec-sel':
            await se.exec_sel(e.data.data)
            complete(e, 'exec-sel-done')
            break
        default:
            throw new Error(`Unknown worker command: ${e.data.type}`)
    }
}

// WW => DC
se.send = (type: string, data: any, id?: string) => {
    id = id ?? Utils.uuid()
    switch (type) {
        case 'overlay-data': {
            const transfer: ArrayBuffer[] = []
            const panes = data.map((pane: any) => ({
                ...pane,
                overlays: pane.overlays.map((overlay: any) => {
                    const packed = packRows(overlay.data)
                    if (!packed) return overlay
                    transfer.push(packed.values.buffer)
                    return { ...overlay, data: packed }
                })
            }))
            self.postMessage({ type, id, data: panes }, { transfer })
            break
        }
        case 'data-uploaded':
        case 'overlay-update':
        case 'engine-state':
        case 'modify-overlay':
        case 'module-data':
        case 'script-signal':
            self.postMessage({
                type,
                data,
                id
            })
            break
    }
}
