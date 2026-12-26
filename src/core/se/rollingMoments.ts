// Mean & standard deviation of the last "len" values of a time-series.
// Long windows are summed in blocks, so a new candle costs the same at any length

import se from './script_engine'
import type { TimeSeries, ScriptEnv } from './script_std'

const BUF_INC = 5

// Shorter windows are scanned: it's as fast & keeps their results bit-identical
export const MIN_ROLLING = 64

// In a nearly flat window (deviation below len * MIN_SPREAD * mean) rounding of the
// scanned mean becomes visible, e.g. in cci(). Scan it to give the same result
const MIN_SPREAD = 1e-9

const WRITE = String.raw`(?:(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])|\+\+|--|(?:of|in)\b)`
const UNSAFE = [
    // Assignments to an element, length or destructuring pattern
    new RegExp(String.raw`(?:[\]}]|\.\s*length)[)\]}\s]*${WRITE}`),
    /(?:\+\+|--)\s*(?:[(\[]|[\p{ID_Continue}$]+\s*(?:\?\.|[.[(]))/u,
    // Calls of a computed method
    /\][)\s]*(?:\?\.)?\s*[(`]/,
    // Mutators, dynamic code & access to the engine
    /\b(?:unshift|shift|pop|splice|sort|reverse|fill|copyWithin|delete|call|apply|bind)\b/,
    /\b(?:Object|Reflect|Function|eval|import|constructor|prototype|arguments|globalThis)\b/,
    /(?<!\bpane\.)\bself\b|\b(?:se|shared|env|_add_i)\b|__\w+__|\\/
]

/**
 * Check that a script can't change older values of a time-series. Writing to
 * x[0] is fine. Unclear code is reported as unsafe
 * @param code - Script code with literals replaced by protectLiterals()
 */
export function keepsHistory(code: string): boolean {
    code = code
        .replace(/__navy_literal_+\d+__/g, ' ')
        .replace(/([\p{ID_Continue}$])\s*\[\s*0\s*\]/gu, '$1')
        .replace(/\b(?:let|const|var)\s*(?:\[[\w$\s,]*\]|\{[\w$\s,:]*\})/g, 'let x')
    return !UNSAFE.some(x => x.test(code))
}

// The window is split into "tail" (candles closed before the block started),
// "head" (closed since then) and the current value, which is always read anew.
// Nothing is ever subtracted from the sums, so errors can't build up
export class RollingWindow {
    src: TimeSeries
    len: number
    bar: number
    left = 0 // Tail values still in the window
    ref = 0 // Values are summed relative to this one, it never leaves the block
    tail: Float64Array | null = null // Sums of the last i values & squares
    // Compensated sums (Knuth's TwoSum)
    sum = 0
    sumErr = 0
    sq = 0
    sqErr = 0

    constructor(src: TimeSeries, len: number, bar: number) {
        this.src = src
        this.len = len
        this.bar = bar
    }

    // Take in the candle closed by the current one
    advance(): void {
        if (--this.left > 0) this.add(this.src[1])
        else this.rebuild()
        this.bar++
    }

    rebuild(): void {
        const { src, len } = this
        const tail = (this.tail ??= new Float64Array(2 * len))
        this.ref = src[1]
        this.reset()
        for (let i = 1; i < len; i++) {
            this.add(src[i])
            tail[2 * i] = this.sum + this.sumErr
            tail[2 * i + 1] = this.sq + this.sqErr
        }
        this.reset()
        this.left = len - 1
    }

    reset(): void {
        this.sum = this.sumErr = this.sq = this.sqErr = 0
    }

    add(x: unknown): void {
        // Anything but a finite number makes the sums NaN => fallback to scan
        const d = typeof x === 'number' ? x - this.ref : NaN
        let t = this.sum + d
        let b = t - this.sum
        this.sumErr += this.sum - (t - b) + (d - b)
        this.sum = t
        const d2 = d * d
        t = this.sq + d2
        b = t - this.sq
        this.sqErr += this.sq - (t - b) + (d2 - b)
        this.sq = t
    }

    // Mean & deviation, undefined if the window has to be scanned
    moments(): [number, number] | undefined {
        const { len, left, ref } = this
        const x: unknown = this.src[0]
        const d = typeof x === 'number' ? x - ref : NaN
        const shift = (this.tail![2 * left] + (this.sum + this.sumErr) + d) / len
        const sq = this.tail![2 * left + 1] + (this.sq + this.sqErr) + d * d
        const mean = ref + shift
        const dev = Math.sqrt(sq / len - shift * shift)
        if (dev < Infinity && dev >= len * MIN_SPREAD * Math.abs(mean)) return [mean, dev]
    }
}

// Update the window of a call site & get its moments, if older values of the
// series are known to be the same as on the previous candle
function rolling(
    env: ScriptEnv,
    src: TimeSeries,
    len: number,
    id: string
): [number, number] | undefined {
    if (!(len >= MIN_ROLLING) || !se.keepsHistory || !Number.isInteger(len)) return
    if (!src?.__id__ || src.__tf__) return
    // Count shifts of this very array. Time-series of a script can miss a candle
    let bar: number
    if (env.tss[src.__id__] === src) bar = env.bar
    else if (env.shared[src.__id__] === src) bar = se.bar
    else return

    const win = env.windows.get(id)
    const age = win && win.src === src && win.len === len ? bar - win.bar : -1
    // The first call only marks the window, so irregular calls don't rebuild it
    if (age < 0 || age > 1 || src.length < len || !(src.__len__! >= len)) {
        env.windows.set(id, new RollingWindow(src, len, bar))
        return
    }
    if (age) win!.advance()
    if (win!.left) return win!.moments()
}

// Request the same buffer as indexing up to src[len - 1] does
function track(src: TimeSeries, len: number): void {
    if (!src?.__id__) return
    let i: number
    while ((i = Math.max(Math.ceil(src.__len__ || 0), 0)) < len) src.__len__ = i + BUF_INC
}

function scanMean(src: TimeSeries, len: number): number {
    track(src, len)
    let sum = 0
    for (let i = 0; i < len; i++) {
        sum = sum + src[i]
    }
    return sum / len
}

function scanDev(src: TimeSeries, len: number, mean: number): number {
    let sqd = 0
    for (let i = 0; i < len; i++) {
        const d = src[i] + -mean
        sqd += d * d
    }
    return Math.sqrt(sqd / len)
}

/**
 * Mean of the last "len" values
 * @param id - Id of the call site
 */
export function mean(env: ScriptEnv, src: TimeSeries, len: number, id: string): number {
    return rolling(env, src, len, id)?.[0] ?? scanMean(src, len)
}

/**
 * Mean & standard deviation of the last "len" values
 * @param id - Id of the call site
 */
export function moments(
    env: ScriptEnv,
    src: TimeSeries,
    len: number,
    id: string
): [number, number] {
    const res = rolling(env, src, len, id)
    if (res) return res
    const avg = scanMean(src, len)
    return [avg, scanDev(src, len, avg)]
}
