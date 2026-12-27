// Script engine

import ScriptEnv, { Script, SharedData } from './script_env'
import Utils from '../../stuff/utils'
import * as u from './script_utils'
import symstd from './symstd'
import TS from './script_ts'
import { onlyDisplay } from './displayProps'
import { TimeSeries } from './script_std'

type ScriptDelta = Record<string, Record<string, unknown>>

export interface OverlayUpdate {
    start: number
    data: any[][]
}

export function mergeDeltas(deltas: ScriptDelta[]): ScriptDelta {
    const merged: ScriptDelta = {}
    for (const delta of deltas) {
        for (const id of Object.keys(delta)) {
            merged[id] = { ...merged[id], ...delta[id] }
        }
    }
    return merged
}

const DEF_LIMIT = 5

interface DataSource {
    id: string
    data: TimeSeries | number[][]
    last_upd?: number
}

interface Mod {
    pre_run?: (sel: string[]) => void
    post_run?: (sel: string[]) => void
    pre_step?: (sel: string[]) => void
    post_step?: (sel: string[]) => void
    pre_env?: (id: string, script: Script) => void
    new_env?: (id: string, script: Script) => void
}

interface PaneStruct {
    id: string
    uuid: string
    scripts?: { uuid: string; settings?: { execOrder?: number } }[]
    overlays?: unknown[]
}

interface UpdateEvent {
    data: {
        id: string
    }
}

class ScriptEngine {
    map: { [key: string]: any }
    data: { [key: string]: DataSource }
    queue: unknown[]
    delta_queue: ScriptDelta[]
    update_queue: [TimeSeries[], UpdateEvent][]
    sett: { [key: string]: unknown }
    state: { [key: string]: unknown }
    mods: { [key: string]: Mod }
    std_plus: { [key: string]: Function }
    tf: number | undefined
    open!: TimeSeries
    high!: TimeSeries
    low!: TimeSeries
    close!: TimeSeries
    vol!: TimeSeries
    tss!: { [key: string]: TimeSeries }
    shared!: SharedData
    iter!: number
    t!: number
    skip!: boolean
    running!: boolean
    task!: string
    _restart!: boolean
    perf!: number
    data_size!: number
    range!: [number, number]
    custom_main: TimeSeries | null

    constructor() {
        this.map = {}
        this.data = {}
        this.queue = []
        this.delta_queue = []
        this.update_queue = []
        this.sett = {}
        this.state = {}
        this.mods = {}
        this.std_plus = {}
        this.tf = undefined
        this.custom_main = null
    }

    async exec_all(): Promise<void> {
        if (!this.data.ohlcv) {
            console.warn(
                '[ScriptEngine] exec_all: no this.data.ohlcv, skipping (upload-data may not have run)'
            )
            return
        }
        // Let current run() finish; don't overwrite map/paneStruct or we get "reading 'step' of undefined"
        if (this.running) return

        this.map = this.struct_to_map((self as any).paneStruct)

        const initResult = this.init_state()
        if (!initResult) return
        this.init_map()

        if (Object.keys(this.map).length) {
            await this.run()
            this.drain_queues()
        } else {
            this.send('overlay-data', this.format_data())
        }
        this.send_state()
    }

    // Built-ins create their overlays on the first bar, in execution order.
    // Keep the actual overlay objects captured by Pane.paneLib for live ticks.
    async edit_scripts(panes: PaneStruct[], keep: string[]): Promise<void> {
        const previous = this.map
        const retained = new Set(keep)
        const oldPanes: PaneStruct[] = (self as any).paneStruct
        for (const pane of panes) {
            const old = oldPanes.find(p => p.uuid === pane.uuid)
            pane.overlays = old?.overlays?.filter((ov: any) => retained.has(ov.prod)) || []
        }
        ;(self as any).paneStruct = panes
        this.map = this.struct_to_map(panes)
        const run = Object.keys(this.map).filter(id => !retained.has(id))
        if (run.length) this.init_state(run, true)
        for (const id of Object.keys(this.map)) {
            if (retained.has(id)) {
                const env = previous[id].env
                this.map[id] = previous[id]
                env.pane.paneMap = env.pane.createMap()
            } else {
                this.add_script(this.map[id])
            }
        }
        if (run.length) await this.run(run, false)
        const order = new Map(Object.keys(this.map).map((id, i) => [id, i]))
        for (const pane of panes) {
            pane.overlays!.sort((a: any, b: any) => order.get(a.prod)! - order.get(b.prod)!)
        }
        const data = this.format_data()
        for (const pane of data) {
            pane.overlays = pane.overlays.map((ov: any) =>
                retained.has(ov.prod) ? { ...ov, data: null } : ov)
        }
        this.send('overlay-data', data)
        this.send_state()
    }

    async exec_sel(delta: any): Promise<void> {
        if (!this.data.ohlcv) return

        let sel = Object.keys(delta).filter(x => x in this.map)

        if (!sel.length) return
        if (!this.init_state(sel, true)) {
            this.delta_queue.push(delta)
            return
        }

        for (var id in delta) {
            if (!this.map[id]) continue

            this.clear_script_overlays(id)

            if (!this.map[id].props) this.map[id].props = {}
            let props = this.map[id].props
            for (var k in delta[id]) {
                // Support both plain values and { val: ... } objects
                const value = delta[id][k]
                if (typeof props[k] === 'object' && props[k] !== null && 'val' in props[k]) {
                    props[k].val = value
                } else {
                    props[k] = value
                }
            }

            this.add_script(this.map[id])
        }

        await this.run(sel)
        this.drain_queues()
        this.send_state()
    }

    // Same messages and overlay order as exec_sel(), with the rows of the last
    // run. Refuses before any change unless each edit only affects the specs.
    async restyle(delta: ScriptDelta, settled: Set<string>): Promise<boolean> {
        const rows = this.data.ohlcv?.data as number[][] | undefined
        if (this.running || !rows?.length || this.iter !== rows.length - 1 ||
            this.t !== rows[rows.length - 1][0] || Object.keys(this.mods).length) return false
        const edits: { script: any; pane: any; ov: any }[] = []
        for (const id of Object.keys(delta)) {
            const script = settled.has(id) ? this.map[id] : undefined
            const env = script?.env
            if (!env || env.shared !== this.shared || script.overlay || !delta[id] ||
                !onlyDisplay(script.code, script.props, delta[id])) return false
            const outputs: any[] = Object.values(env.pane.name2ov)
            const pane = ((self as any).paneStruct as PaneStruct[]).find(p => p.uuid === env.pane.selfId)
            if (outputs.length !== 1 || !pane?.overlays?.includes(outputs[0])) return false
            edits.push({ script, pane, ov: outputs[0] })
        }
        if (!edits.length) return false

        const t1 = Utils.now()
        this.send('engine-state', { running: true })
        // Let a burst of edits merge, as it does during a calculation.
        await Utils.pause(0)
        for (const { script, pane, ov } of edits) {
            Object.assign(script.props, delta[script.uuid])
            // Live ticks hold this overlay object, so refill it in place.
            script.env.init()
            const { name = ov.name, settings = {}, props = {} } = script.env.output.specs
            Object.assign(ov, { name, settings, props, uuid: Utils.uuid3() })
            // An override can assign another script's overlay to this producer.
            this.clear_script_overlays(script.uuid)
            pane.overlays.push(ov)
        }
        this.perf = Utils.now() - t1
        this.send_state()
        this.send('overlay-data', this.format_data())
        this.send_state()
        return true
    }

    clear_script_overlays(scriptId: string): void {
        const paneStruct = (self as any).paneStruct || []
        for (var pane of paneStruct) {
            if (!pane.overlays) continue
            pane.overlays = pane.overlays.filter((ov: any) => ov.prod !== scriptId)
        }
    }

    add_script(s: any): void {
        let script = (self as any).scriptLib?.iScripts?.[s.type]
        if (!script) {
            delete this.map[s.uuid]
            return
        }

        try {
            s.code = {
                init: script.code?.init || '',
                update: script.code?.update || '',
                post: script.code?.post || ''
            }

            symstd.parse(s)

            for (var id in this.mods) {
                this.mods[id].pre_env?.(s.uuid, s)
            }

            s.env = new ScriptEnv(
                s,
                Object.assign(
                    this.shared,
                    {
                        open: this.open,
                        high: this.high,
                        low: this.low,
                        close: this.close,
                        vol: this.vol,
                        dss: this.data,
                        t: () => this.t,
                        iter: () => this.iter,
                        tf: this.tf,
                        range: this.range,
                        onclose: true
                    },
                    this.tss
                ) as SharedData
            )

            this.map[s.uuid] = s

            for (var id in this.mods) {
                this.mods[id].new_env?.(s.uuid, s)
            }

            s.env.build()
        } catch (err) {
            delete this.map[s.uuid]
            throw err
        }
    }

    update(candles: any[], e: any): void {
        if (!this.data.ohlcv || !this.data.ohlcv.data?.length) {
            return this.send_update(e.data.id)
        }

        if (this.running) {
            this.update_queue.push([candles, e])
            return
        }

        if (!this.shared) return this.send_update(e.data.id)

        const starts: Record<string, number> = {}
        for (const pane of (self as any).paneStruct || []) {
            for (const ov of pane.overlays || []) {
                // Overlay writes replace the final row or append new rows.
                starts[ov.uuid] = Math.max(ov.data.length - 1, 0)
            }
        }

        let mfs1 = this.make_mods_hooks('pre_step')
        let mfs2 = this.make_mods_hooks('post_step')

        let step = (sel: string[], unshift: boolean) => {
            for (var m = 0; m < mfs1.length; m++) {
                mfs1[m](sel)
            }

            for (var id of sel) {
                this.map[id].env?.step?.(unshift)
            }

            for (var m = 0; m < mfs2.length; m++) {
                mfs2[m](sel)
            }
        }

        try {
            let ohlcv = this.data.ohlcv.data as number[][]
            const sel = Object.keys(this.map)
            this.shared.event = 'update'

            for (const candle of candles) {
                const last = ohlcv[ohlcv.length - 1]
                if (candle[0] < last[0]) continue
                const append = candle[0] > last[0]
                if (append) {
                    this.shared.onclose = true
                    step(sel, false)
                    ohlcv.push(candle)
                } else {
                    ohlcv[ohlcv.length - 1] = candle
                }
                this.iter = ohlcv.length - 1
                this.t = candle[0]
                this.step(candle, append)
                this.shared.onclose = false
                step(sel, append)
                this.limit()
            }

            if (e.data.data?.history) {
                // Refreshes replace generated IDs and rows, including any
                // values edited by callers since the last calculation.
                const panes = this.format_data()
                for (const pane of panes) {
                    for (const ov of pane.overlays) ov.uuid = Utils.uuid3()
                }
                this.send('overlay-data', panes)
                this.recalc_size()
                this.send('overlay-update', { applied: true }, e.data.id)
            } else {
                this.send_update(e.data.id, starts)
                this.send_state()
            }
        } catch (err) {
            this.send_state()
            throw err
        }
    }

    init_state(sel?: string[], preserveShared = false): boolean {
        sel = sel ?? Object.keys(this.map)
        let task = sel.join(',')

        if (this.running) return false

        if (preserveShared && this.shared) {
            // Existing indicator environments hold these arrays directly.
            for (const ts of [this.open, this.high, this.low, this.close, this.vol,
                ...Object.values(this.tss)]) {
                ts.length = 0
                delete ts.__t0__
                delete ts.__sourceTime__
                delete ts.__sourceVolume__
            }
        } else {
            this.open = TS('open', [])
            this.high = TS('high', [])
            this.low = TS('low', [])
            this.close = TS('close', [])
            this.vol = TS('vol', [])
            this.tss = {}
            this.std_plus = {}
            this.shared = {} as SharedData
        }

        this.iter = 0
        this.t = 0
        this.skip = false
        this.running = false
        this.task = task

        return true
    }

    struct_to_map(struct: any[]): { [key: string]: any } {
        let map: { [key: string]: any } = {}
        let list: any[] = []
        for (var pane of struct) {
            for (var s of pane.scripts || []) {
                list.push([s.uuid, s, s.settings?.execOrder ?? 1])
            }
        }
        list.sort((a, b) => a[2] - b[2])
        list.forEach(x => {
            map[x[0]] = x[1]
        })
        return map
    }

    std_inject(std: any): any {
        let proto = Object.getPrototypeOf(std)
        Object.assign(proto, this.std_plus)
        return std
    }

    send_state(): void {
        this.send('engine-state', {
            scripts: Object.keys(this.map).length,
            last_perf: this.perf,
            iter: this.iter,
            last_t: this.t,
            data_size: this.data_size,
            running: false
        })
    }

    send_update(taskId: string, starts?: Record<string, number>): void {
        this.send('overlay-update', this.format_update(starts), taskId)
    }

    init_map(): void {
        for (var id in this.map) {
            this.add_script(this.map[id])
        }
    }

    async run(sel?: string[], publish = true): Promise<void> {
        var t1 = Utils.now()
        sel = sel || Object.keys(this.map)
        this.running = true

        try {
            this.send('engine-state', { running: true })
            this.pre_run_mods(sel)
            let mfs1 = this.make_mods_hooks('pre_step')
            let mfs2 = this.make_mods_hooks('post_step')

            for (var id of sel) {
                this.map[id].env.init()
            }

            let ohlcv = this.data.ohlcv.data as number[][]
            let start = this.start(ohlcv)
            this.shared.event = 'step'

            for (var i = start; i < ohlcv.length; i++) {
                if (i % 5000 === 0) await Utils.pause(0)
                if (this.restarted()) {
                    return
                }

                this.iter = i - start
                this.t = ohlcv[i][0]
                this.step(ohlcv[i])
                this.shared.onclose = i !== ohlcv.length - 1

                for (var m = 0; m < mfs1.length; m++) {
                    mfs1[m](sel)
                }

                for (var id of sel) this.map[id].env?.step?.()

                for (var m = 0; m < mfs2.length; m++) {
                    mfs2[m](sel)
                }

                this.limit()
            }

            for (var id of sel) {
                this.map[id].env?.output?.post?.()
            }
            this.post_run_mods(sel)
        } finally {
            this.perf = Utils.now() - t1
            this.running = false
            this.send_state()
        }

        if (publish) this.send('overlay-data', this.format_data())
    }

    step(data: number[], unshift = true): void {
        if (unshift) {
            this.open.unshift(data[1])
            this.high.unshift(data[2])
            this.low.unshift(data[3])
            this.close.unshift(data[4])
            this.vol.unshift(data[5])
            for (var id in this.tss) {
                if (this.tss[id].__tf__) {
                    this.tss[id].__fn__?.(0)
                } else {
                    this.tss[id].unshift((this.tss[id].__fn__?.(0) as unknown as number) ?? 0)
                }
            }
        } else {
            this.open[0] = data[1]
            this.high[0] = data[2]
            this.low[0] = data[3]
            this.close[0] = data[4]
            this.vol[0] = data[5]
            for (var id in this.tss) {
                if (this.tss[id].__tf__) {
                    this.tss[id].__fn__?.(0)
                } else {
                    this.tss[id][0] = (this.tss[id].__fn__?.(0) as unknown as number) ?? 0
                }
            }
        }
    }

    limit(): void {
        this.open.length = this.open.__len__ || DEF_LIMIT
        this.high.length = this.high.__len__ || DEF_LIMIT
        this.low.length = this.low.__len__ || DEF_LIMIT
        this.close.length = this.close.__len__ || DEF_LIMIT
        this.vol.length = this.vol.__len__ || DEF_LIMIT
        for (const id in this.tss) {
            const ts = this.tss[id]
            ts.length = ts.__len__ || DEF_LIMIT
        }
    }

    start(ohlcv: number[][]): number {
        let depth = this.sett.script_depth as number | undefined
        return depth ? Math.max(ohlcv.length - depth, 0) : 0
    }

    drain_queues(): void {
        if (this.queue.length) {
            this.exec_all()
        } else if (this.delta_queue.length) {
            void this.exec_sel(mergeDeltas(this.delta_queue.splice(0)))
        } else {
            while (this.update_queue.length) {
                let upd = this.update_queue.shift()
                if (upd) this.update(upd[0], upd[1])
            }
        }
    }

    format_data(): any[] {
        const result = (self as any).paneStruct.map((x: any) => ({
            id: x.id,
            uuid: x.uuid,
            overlays: this.override_overlays(x.overlays || [])
        }))
        return result
    }

    override_overlays(ovs: any[]): any[] {
        for (var ov of ovs) {
            let s = this.map[ov.prod]
            if (!s) continue
            if (s.overlay) {
                ov = u.overrideOverlay(ov, s.overlay)
            }
        }
        return ovs
    }

    format_update(starts?: Record<string, number>): Record<string, OverlayUpdate> {
        const map: Record<string, OverlayUpdate> = {}
        for (var pane of (self as any).paneStruct || []) {
            for (var ov of pane.overlays || []) {
                const start = starts ? starts[ov.uuid] ?? 0 : Math.max(ov.data.length - 1, 0)
                map[ov.uuid] = { start, data: ov.data.slice(start) }
            }
        }
        return map
    }

    restarted(): boolean {
        if (this._restart) {
            this._restart = false
            this.running = false
            this.perf = 0
            return true
        }
        return false
    }

    remove_scripts(ids: string[]): void {
        for (var id of ids) delete this.map[id]
        this.send_state()
    }

    pre_run_mods(sel: string[]): void {
        for (var id in this.mods) {
            this.mods[id].pre_run?.(sel)
        }
    }

    post_run_mods(sel: string[]): void {
        for (var id in this.mods) {
            this.mods[id].post_run?.(sel)
        }
    }

    make_mods_hooks(name: keyof Mod): any[] {
        let arr: any[] = []
        for (var id in this.mods) {
            const mod = this.mods[id]
            const fn = mod[name]
            if (fn) arr.push(fn.bind(mod))
        }
        return arr
    }

    recalc_size(): void {
        while (true) {
            var sz = u.size_of_dss(this.data) / (1024 * 1024)
            let lim = this.sett.ww_ram_limit as number | undefined
            if (lim && sz > lim) {
                this.limit_size()
            } else break
        }
        this.data_size = +sz.toFixed(2)
        this.send_state()
    }

    limit_size(): void {
        let dss = Object.values(this.data).map(x => ({
            id: x.id,
            t: x.last_upd
        }))
        dss.sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
        if (dss.length) {
            delete this.data[dss[0].id]
        }
    }

    send(type: string, data: any, taskId?: string): void {
        // Send to worker or main thread
    }
}

export default new ScriptEngine()
