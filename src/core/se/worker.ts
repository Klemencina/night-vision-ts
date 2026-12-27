// Web-worker

import se, { mergeDeltas } from './script_engine'
import Utils from '../../stuff/utils'
import * as u from './script_utils'
import { DatasetWW } from './dataset'
import { setBuiltIns } from './shippedScripts'
import { changedTail, matchesRows, packRows, unpackCandles } from './rowTransfer'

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

// Only a successful run followed by an uninterrupted sequence of ticks
// can supply live environments. Errors and other commands break the chain.
let editRevision: number | undefined

// Custom indicators can change anything in this worker. Once a library may
// have run one, never reuse results again, even after it is replaced.
let reusable = true

// Custom overlays can write to generated rows, even while they are being
// removed, so later edits always return fresh ones.
let customLoaded = false

async function handleMessage(e: WorkerMessage): Promise<void> {
    // Keep init() ordered with queued work without invalidating verified history.
    if (e.data.type === 'scripts-ready') return complete(e, 'scripts-ready-done')
    const current = editRevision !== undefined && e.data.revision === editRevision + 1
    editRevision = undefined
    switch (e.data.type) {
        case 'upload-scripts':
            setBuiltIns(e.data.data.builtIns, e.data.data.iScripts)
            if (!e.data.data.builtinsOnly) customLoaded = true
            ;(self as any).scriptLib = e.data.data
            reusable &&= !!e.data.data.drawingOnly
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
                if (id === 'ohlcv' && data?.values instanceof Float64Array) data = unpackCandles(data)
                se.data[id] = new DatasetWW(id, data) as any
            }
            se.recalc_size()
            const editable = reusable && !!(self as any).scriptLib.drawingOnly &&
                !Object.keys(se.mods).length && Object.keys(se.data).length === 1
            se.send('data-uploaded', { editable }, e.data.id)
            break
        }
        case 'update-data':
        case 'edit-scripts': {
            if (!e.data.data.history) {
                DatasetWW.update_all(se, e.data.data)
                if (e.data.data.ohlcv) {
                    se.update(e.data.data.ohlcv, e)
                    if (current) editRevision = e.data.revision
                } else {
                    complete(e, 'update-data-done')
                }
                break
            }
            const { panes, keep, history, fresh, outputs } = e.data.data
            const known = new Set(outputs)
            const rows = se.data.ohlcv?.data as number[][] | undefined
            const ready = current && reusable && rows && se.iter === rows.length - 1 && se.t === rows.at(-1)?.[0] &&
                keep.every((id: string) => se.map[id]?.env?.shared === se.shared) &&
                (self as any).paneStruct.every((pane: any) =>
                    (pane.overlays || []).every((ov: any) => known.has(ov.uuid)))
            if (e.data.type === 'update-data') {
                const tail = ready && changedTail(rows, history)
                if (tail) {
                    se.update(tail, e)
                    editRevision = e.data.revision
                } else {
                    self.postMessage({ type: 'update-data-done', id: e.data.id, data: null })
                }
                break
            }
            let applied = ready && matchesRows(rows, history)
            if (applied) {
                se.recalc_size()
                try {
                    await se.edit_scripts(panes, keep, fresh || customLoaded)
                    editRevision = e.data.revision
                } catch (error) {
                    if (!fresh) throw error
                    // The full run reports the error and resets every environment.
                    applied = false
                }
            }
            self.postMessage({ type: 'edit-scripts-done', id: e.data.id, data: { applied } })
            break
        }
        case 'exec-all-scripts':
            ;(self as any).paneStruct = e.data.data
            await se.exec_all()
            editRevision = e.data.revision
            complete(e, 'exec-all-scripts-done')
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
