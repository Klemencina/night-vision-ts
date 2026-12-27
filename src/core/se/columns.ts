// Calculates the history of shipped indicators column by column.
// The regular engine starts every run. As soon as its buffers are full, the next
// candles (up to its next pause) are calculated one series at a time,
// with the same operations in the same order. The results go to the overlays and
// the buffers, so the regular engine can go on from any block as if it had stepped
// through it. It takes over whenever something is unusual, and for the last candle

import type { TimeSeries } from './script_std'
import type { default as ScriptEngine } from './script_engine'
import { onlyShippedScripts } from './shippedScripts'
import KERNELS, { SOURCES, type Kernel } from './columnKernels'

export const BLOCK = 5000 // Candles between two pauses of the engine
const MIN = 64 // Shortest block, also the candles before the first one

export type Column = Float64Array
/** Values of an overlay & its offset in candles */
export type Output = [Column[], number?]

/**
 * Series of an indicator during a block. The functions are named after the ones of
 * ScriptStd that they repeat & give the series the same ids
 */
export class Columns {
    open!: Column
    high!: Column
    low!: Column
    close!: Column
    volume!: Column
    hasVolume = false // Often there is none
    first = 0 // Times of the first & last candle of the block
    last = 0
    tss!: Record<string, TimeSeries>
    cols = new Map<string, Column>()
    pool: Column[] = []
    pad = 0 // Earlier candles, stored before the block
    n = 0 // Candles in the block

    resize(pad: number): void {
        if (pad === this.pad) return
        this.pad = pad
        this.pool = []
        for (const k of ['open', 'high', 'low', 'close', 'volume'] as const) this[k] = this.create()
    }

    create(): Column {
        return new Float64Array(this.pad + BLOCK)
    }

    /** Copy prices of the candles that start at rows[from] */
    load(rows: number[][], from: number): boolean {
        const { open, high, low, close, volume } = this
        let last = -Infinity
        this.hasVolume = true
        for (let i = 0; i < this.pad + this.n; i++) {
            const row = rows[from + i]
            if (!Array.isArray(row)) return false
            const t = row[0], o = row[1], h = row[2], l = row[3], c = row[4]
            if (!Number.isSafeInteger(t) || t <= last) return false
            if (!Number.isFinite(o) || !Number.isFinite(h)) return false
            if (!Number.isFinite(l) || !Number.isFinite(c)) return false
            // Scripts can fail on other types, all of them have to be at that candle
            if (row[5] != null && typeof row[5] !== 'number') return false
            last = t
            open[i] = o
            high[i] = h
            low[i] = l
            close[i] = c
            volume[i] = row[5]
            this.hasVolume &&= Number.isFinite(row[5])
        }
        this.first = rows[from + this.pad][0]
        this.last = last
        return true
    }

    get vol(): Column {
        if (!this.hasVolume) throw new Error('Unusual volume')
        return this.volume
    }

    /** Series of the script with its latest values before the block */
    col(id: string): Column {
        const known = this.cols.get(id)
        if (known) return known
        const ts = this.tss[id]
        if (!ts || ts.length > this.pad) throw new Error('Unusual series')
        // Samplers of 1 ms add a value on every candle, as other series
        // do, unless their clock is ahead or broken by an earlier candle
        if (ts.__tf__ && !(ts.__tf__ === 1 && this.first >= ts.__t0__! + 1)) {
            throw new Error('Unusual series')
        }
        const y = (this.pool[this.cols.size] ??= this.create())
        for (let k = 0; k < ts.length; k++) {
            if (typeof ts[k] !== 'number') throw new Error('Unusual series')
            y[this.pad - 1 - k] = ts[k]
        }
        this.cols.set(id, y)
        return y
    }

    /** Other series of the script should be unused since the first candles */
    isComplete(): boolean {
        return Object.keys(this.tss).every(id =>
            this.cols.has(id) || Array.from(this.tss[id]).every(x => x === undefined))
    }

    /** Write the latest values back */
    restore(): void {
        for (const id in this.tss) {
            const ts = this.tss[id]
            const y = this.cols.get(id)
            if (!y) continue
            for (let k = 0; k < ts.length; k++) ts[k] = y[this.pad + this.n - 1 - k]
            if (ts.__tf__) ts.__t0__ = this.last
        }
    }

    // Calculate a value for each candle of the block
    map(id: string, f: (i: number) => number): Column {
        const y = this.col(id)
        for (let i = this.pad, end = i + this.n; i < end; i++) y[i] = f(i)
        return y
    }

    /** Values that are not a series of the script */
    temp(k: number, f: (i: number) => number): Column {
        const y = (this.pool[this.cols.size] ??= this.create())
        this.cols.set(`temp${k}`, y)
        for (let i = this.pad, end = i + this.n; i < end; i++) y[i] = f(i)
        return y
    }

    // Sum of the last values, divided by `div`
    total(id: string, x: Column, len: number, div: number): Column {
        const y = this.col(id)
        const end = this.pad + this.n
        let i = this.pad
        // Windows of 4 candles side by side, each one from its newest value
        for (; i + 3 < end; i += 4) {
            let a = 0, b = 0, c = 0, d = 0
            for (let j = i, last = i - len; j > last; j--) {
                a += x[j]
                b += x[j + 1]
                c += x[j + 2]
                d += x[j + 3]
            }
            y[i] = a / div
            y[i + 1] = b / div
            y[i + 2] = c / div
            y[i + 3] = d / div
        }
        for (; i < end; i++) {
            let sum = 0
            for (let j = i, last = i - len; j > last; j--) sum += x[j]
            y[i] = sum / div
        }
        return y
    }

    sma(x: Column, len: number, _id: string): Column {
        return this.total(`${_id}<-sma(${len})`, x, len, len)
    }

    sum(x: Column, len: number, _id: string): Column {
        return this.total(`${_id}<-sum(${len})`, x, len, 1)
    }

    wma(x: Column, len: number, _id: string): Column {
        return this.map(`${_id}<-wma(${len})`, i => {
            let norm = 0
            let sum = 0
            for (let k = 0; k < len; k++) {
                const w = (len - k) * len
                norm += w
                sum += x[i - k] * w
            }
            return sum / norm
        })
    }

    change(x: Column, len: number, _id: string): Column {
        return this.map(`${_id}<-change(${len})`, i => x[i] - x[i - len])
    }

    sub(x: Column, y: Column, _id: string): Column {
        return this.map(`${_id}<-sub`, i => x[i] - y[i])
    }

    div(x: Column, y: Column, _id: string): Column {
        return this.map(`${_id}<-div`, i => x[i] / y[i])
    }

    stdev(x: Column, len: number, _id: string): Column {
        const id = `${_id}<-stdev(${len})`
        const avg = this.sma(x, len, id)
        return this.map(id, i => {
            const mean = avg[i]
            let sum = 0
            for (let j = i, last = i - len; j > last; j--) {
                const d = x[j] - mean
                sum += d * d
            }
            return Math.sqrt(sum / len)
        })
    }

    // y = (a * x + b * previous y) / div
    smooth(id: string, x: Column, a: number, b: number, div: number): Column {
        const y = this.col(id)
        const { pad, n } = this
        let last = y[pad - 1]
        for (let i = pad, end = pad + n; i < end; i++) y[i] = last = (a * x[i] + b * last) / div
        // ScriptStd starts over with sma() after NaN, which would last until here
        if (last !== last) throw new Error('Unusual series')
        return y
    }

    ema(x: Column, len: number, _id: string): Column {
        const a = 2 / (len + 1)
        return this.smooth(`${_id}<-ema(${len})`, x, a, 1 - a, 1)
    }

    rma(x: Column, len: number, _id: string): Column {
        return this.smooth(`${_id}<-rma(${len})`, x, 1, len - 1, len)
    }

    atr(len: number, _id: string): Column {
        const { high, low, close } = this
        const id = `${_id}<-atr(${len})`
        const tr = this.map(id, i => Math.max(
            Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1])),
            Math.abs(low[i] - close[i - 1])
        ))
        return this.rma(tr, len, id)
    }

    tr(_id: string): Column {
        const { high, low, close } = this
        return this.map(`${_id}<-tr(false)`, i => Math.max(
            high[i] - low[i],
            Math.abs(high[i] - close[i - 1]),
            Math.abs(low[i] - close[i - 1])
        ))
    }

    kc(x: Column, len: number, mult: number, useTr: boolean, _id: string): Column[] {
        const { high, low } = this
        const id = `${_id}<-kc(${len},${mult},${useTr})`
        const basis = this.ema(x, len, id + '1')
        const range = useTr ? this.tr(id + '2') : this.map(id + '3', i => high[i] - low[i])
        const ema = this.ema(range, len, id + '4')
        return [
            basis,
            this.map(id + '5', i => basis[i] + ema[i] * mult),
            this.map(id + '6', i => basis[i] - ema[i] * mult)
        ]
    }

    // Only for prices, there is no NaN. The newest of equal values wins (0 & -0)
    extremum(id: string, x: Column, len: number, sign: number): Column {
        const y = this.col(id)
        let at = -1
        for (let i = this.pad, end = i + this.n; i < end; i++) {
            if (at >= 0 && at > i - len) {
                if (sign * x[i] >= sign * x[at]) at = i
            } else {
                at = i
                for (let j = i - 1; j > i - len; j--) if (sign * x[j] > sign * x[at]) at = j
            }
            y[i] = x[at]
        }
        return y
    }

    highest(x: Column, len: number, _id: string): Column {
        return this.extremum(`${_id}<-highest(${len})`, x, len, 1)
    }

    lowest(x: Column, len: number, _id: string): Column {
        return this.extremum(`${_id}<-lowest(${len})`, x, len, -1)
    }
}

/** Fast part of a historical calculation */
export default class ColumnRun {
    se: typeof ScriptEngine
    sel: string[]
    rows: number[][]
    start: number
    next: number // Candle of the next attempt
    kernels = new Map<string, Kernel>()
    columns = new Columns()

    constructor(se: typeof ScriptEngine, sel: string[], rows: number[][], start: number) {
        this.se = se
        this.sel = sel
        this.rows = rows
        this.start = start
        this.next = -1
        if (rows.length - start <= 2 * MIN) return
        if (!onlyShippedScripts() || Object.keys(se.mods).length) return
        if (!Number.isInteger(se.tf) || Object.values(se.tss).some(ts => ts.__tf__)) return
        for (const id of sel) {
            const { type, code, props } = se.map[id]
            // An unknown script can do anything to the others, so it stops all columns.
            // Other props can fail on a candle where the columns are ahead of it
            if (!Object.hasOwn(SOURCES, type) || SOURCES[type] !== sourceHash(code) ||
                !Object.values(props).every(isPlain)) {
                this.kernels.clear()
                return
            }
            const kernel = KERNELS[type]
            if (kernel && Object.keys(kernel.props).every(k => kernel.props[k](props[k]))) {
                this.kernels.set(id, kernel)
            }
        }
        if (this.kernels.size) this.next = start + MIN
    }

    /**
     * Calculate the candles from i to the returned end. The regular engine should
     * still step from the returned candle, with the indicators in `rest`
     */
    advance(i: number): { from: number; end: number; rest: string[] } | null {
        const { se, sel, rows, start, columns, kernels } = this
        const seen = i - start
        const all = [se.open, se.high, se.low, se.close, se.vol, ...Object.values(se.tss)]
        let ready = true
        for (const id of kernels.keys()) {
            const series: TimeSeries[] = Object.values(se.map[id].env.tss)
            all.push(...series)
            ready &&= series.every(ts => ts.every(x => x === x && typeof x === typeof ts[0]))
        }
        // All buffers have to be filled by this calculation
        const pad = all.reduce((max, ts) => Math.max(max, ts.length), 0)
        if (pad > seen) {
            this.next = start + pad
            return null
        }
        let end = Math.min(i - (i % BLOCK) + BLOCK, rows.length - 1)
        // Try again soon if some of the indicators have no values yet
        if (!ready) end = Math.min(end, i + seen)
        this.next = end
        if (end - i < MIN) return null

        columns.resize(pad)
        columns.n = end - i
        if (!columns.load(rows, i - pad)) return null
        const rest = sel.filter(id => !kernels.has(id) || !this.calculate(id, i))
        if (rest.length === sel.length) return null
        // Prices of the last candles are enough to fill the shared buffers
        return { from: rest.length ? i : Math.max(i, end - pad), end, rest }
    }

    /** Calculate a block of one indicator. False: nothing is changed */
    calculate(id: string, i: number): boolean {
        const { se, rows, columns, kernels } = this
        const { type, props, env } = se.map[id]
        const { pad, n } = columns
        const overlays: any[] = Object.values(env.pane.name2ov)
        columns.tss = env.tss
        columns.cols.clear()
        let outputs: Output[]
        try {
            outputs = kernels.get(id)!.calculate(columns, props, k => `root<-${type}<-f${k}`)
        } catch {
            return false
        }
        if (outputs.length !== overlays.length || !columns.isComplete()) return false
        const offsets = outputs.map(([, off = 0]) => off * se.tf!)
        // Every candle has to add a row, also when its time is shifted
        const times = [i - 1, i, i + n - 1].map(k => rows[k][0])
        if (!offsets.every((off, k) => times.every(t => Number.isSafeInteger(t + off)) &&
            overlays[k].data.at(-1)?.[0] === times[0] + off)) return false

        outputs.forEach(([cols], k) => {
            const data: number[][] = overlays[k].data
            const off = offsets[k]
            const [a, b, c] = cols
            for (let j = i, x = pad; x < pad + n; j++, x++) {
                const t = rows[j][0] + off
                // Literals are faster & smaller than rows that grow
                if (cols.length === 1) data.push([t, a[x]])
                else if (cols.length === 2) data.push([t, a[x], b[x]])
                else if (cols.length === 3) data.push([t, a[x], b[x], c[x]])
                else data.push([t, ...cols.map(y => y[x])])
            }
        })
        columns.restore()
        return true
    }
}

/** Hash of all parsed sections, the same as in SOURCES if the script was reviewed */
export function sourceHash({ init, update, post }: Record<string, string | undefined>): string {
    const text = [init, update, post].map(x => x || '').join('\n[]\n').replace(/\r/g, '')
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
    return `${text.length}-${(hash >>> 0).toString(16)}`
}

function isPlain(x: unknown): boolean {
    if (Array.isArray(x)) return x.every(y => !Array.isArray(y) && isPlain(y))
    return x == null || ['number', 'string', 'boolean'].includes(typeof x)
}
