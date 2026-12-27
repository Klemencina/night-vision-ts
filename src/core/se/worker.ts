// Web-worker

import se, { mergeDeltas } from './script_engine'
import Utils from '../../stuff/utils'
import * as u from './script_utils'
import { DatasetWW } from './dataset'
import { independent, safeLookbacks } from './independent'
import { displayProps } from './displayProps'
import { changedTail, matchesRows, packRows, unpackRows } from './rowTransfer'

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

// Scripts whose rows match a full run. Only edits and live ticks keep them.
let settled = new Set<string>()

// Custom indicators can alter shared code. Custom overlays can write to generated
// rows, even while they are being removed. Both rule out any reuse for good.
let customLoaded = false

// Shared price buffers keep their size between edits. After an unusual length
// a new run can return other rows, until a full run creates new buffers.
// Scripts settle only while this is set. Uploading any source clears it too.
let safeBuffers = false

function lookbacksSafe(): boolean {
    const bars = (se.data.ohlcv?.data as number[][] | undefined)?.length ?? 0
    return Object.values(se.map).every(({ type, code, props }) => {
        const meta = (self as any).scriptLib.iScripts?.[type]?.propsMeta
        const display = displayProps(code)
        return !!meta && safeLookbacks(meta.filter(({ name }: { name: string }) =>
            name !== 'prec' && !display?.has(name)), props, bars)
    })
}

// Rows without a valid time do not line up with a later full run. That includes
// the last candle, which a tick can correct in place.
function plainTick(data: Record<string, any[][]>): boolean {
    const last = (se.data.ohlcv?.data as number[][] | undefined)?.at(-1)
    return Object.keys(data).length === 1 && Number.isFinite(last?.[0]) &&
        data.ohlcv.every(row => Number.isFinite(row?.[0]))
}

async function handleMessage(e: WorkerMessage): Promise<void> {
    const current = editRevision !== undefined && e.data.revision === editRevision + 1
    editRevision = undefined
    const reusable = settled
    settled = new Set()
    switch (e.data.type) {
        case 'upload-scripts':
            if (!e.data.data.builtinsOnly) customLoaded = true
            safeBuffers = false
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
            const editable = !customLoaded &&
                !Object.keys(se.mods).length && Object.keys(se.data).length === 1
            se.send('data-uploaded', { editable }, e.data.id)
            break
        }
        case 'update-data':
        case 'edit-scripts': {
            if (!e.data.data.history) {
                DatasetWW.update_all(se, e.data.data)
                if (e.data.data.ohlcv) {
                    const plain = plainTick(e.data.data)
                    se.update(e.data.data.ohlcv, e)
                    if (current) editRevision = e.data.revision
                    if (plain) {
                        for (const id of reusable) {
                            if (!independent.has(se.map[id]?.type)) reusable.delete(id)
                        }
                        settled = reusable
                    }
                } else {
                    complete(e, 'update-data-done')
                }
                break
            }
            const { panes, keep, history, outputs } = e.data.data
            const known = new Set(outputs)
            const rows = se.data.ohlcv?.data as number[][] | undefined
            const ready = current && rows && se.iter === rows.length - 1 && se.t === rows.at(-1)?.[0] &&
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
            const applied = ready && matchesRows(rows, history)
            if (applied) {
                se.recalc_size()
                await se.edit_scripts(panes, keep)
                editRevision = e.data.revision
            }
            self.postMessage({ type: 'edit-scripts-done', id: e.data.id, data: { applied } })
            break
        }
        case 'exec-all-scripts':
            ;(self as any).paneStruct = e.data.data
            safeBuffers = false
            await se.exec_all()
            safeBuffers = !customLoaded && lookbacksSafe()
            if (safeBuffers) settled = new Set(Object.keys(se.map))
            editRevision = e.data.revision
            complete(e, 'exec-all-scripts-done')
            break
        case 'exec-sel': {
            const safe = safeBuffers
            safeBuffers = false
            if (!await se.restyle(e.data.data, reusable)) await se.exec_sel(e.data.data)
            safeBuffers = safe && lookbacksSafe()
            if (safeBuffers) {
                for (const id of Object.keys(e.data.data)) {
                    if (Object.hasOwn(se.map, id)) reusable.add(id)
                }
                settled = reusable
            }
            complete(e, 'exec-sel-done')
            break
        }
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
