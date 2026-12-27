// [UPDATE] sections of shipped indicators & the same calculations for whole columns.
// A kernel is used only while the text of the indicator is equal to the one below.
// To change an indicator, change both, or remove its kernel

import type { Columns, Output } from './columns'

export interface Kernel {
    update: string
    /** Props used by the script. Other values are left to the regular engine */
    props: Record<string, (x: unknown) => boolean>
    /** call(n) is the id of the n-th std call in the script */
    calculate: (c: Columns, p: any, call: (n: number) => string) => Output[]
}

const int = (x: unknown) => Number.isInteger(x) && (x as number) > 0
const num = (x: unknown) => Number.isFinite(x)

const KERNELS: Record<string, Kernel> = {
    ATR: {
        update: 'Spline(atr($props.length), this.specs)',
        props: { length: int },
        calculate: (c, p, call) => [[[c.atr(p.length, call(1))]]]
    },
    BB: {
        update: `
let length = $props.length
let stddev = $props.stddev
let [m, h, l] = bb(close, length, stddev)
Band([h[0], m[0], l[0]], this.specs)`,
        props: { length: int, stddev: num },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-bb(${p.length},${p.stddev})`
            const m = c.sma(c.close, p.length, id)
            const dev = c.stdev(c.close, p.length, id)
            const h = c.map(id + '1', i => m[i] + dev[i] * p.stddev)
            const l = c.map(id + '2', i => m[i] - dev[i] * p.stddev)
            return [[[h, m, l]]]
        }
    },
    EMA: {
        update: 'Spline(ema(close, $props.length), this.specs)',
        props: { length: int },
        calculate: (c, p, call) => [[[c.ema(c.close, p.length, call(1))]]]
    },
    MACD: {
        update: `
let $ = $props
let [m, s, h] = macd(close, $.fast, $.slow, $.smooth)

Histogram([h[0], m[0], s[0]], this.specs)`,
        props: { fast: int, slow: int, smooth: int },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-macd(${p.fast}${p.slow}${p.smooth})`
            const fast = c.ema(c.close, p.fast, id + '1')
            const slow = c.ema(c.close, p.slow, id + '2')
            const m = c.sub(fast, slow, id + '3')
            const s = c.ema(m, p.smooth, id + '4')
            return [[[c.sub(m, s, id + '5'), m, s]]]
        }
    },
    RSI: {
        update: 'Range(rsi(close, $props.length), this.specs)',
        props: { length: int },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-rsi(${p.length})`
            const ch = c.change(c.close, 1, call(1))
            const pc = c.map(id + '1', i => Math.max(ch[i], 0))
            const nc = c.map(id + '2', i => -Math.min(ch[i], 0))
            const up = c.rma(pc, p.length, id + '3')
            const down = c.rma(nc, p.length, id + '4')
            return [[[c.map(id + '5', i =>
                down[i] === 0 ? 100 : up[i] === 0 ? 0 : 100 - 100 / (1 + up[i] / down[i]))]]]
        }
    },
    SMA: {
        update: 'Spline(sma(close, $props.length), this.specs)',
        props: { length: int },
        calculate: (c, p, call) => [[[c.sma(c.close, p.length, call(1))]]]
    },
    Stoch: {
        update: `
let $ = $props
let k = sma(stoch(close, high, low, $.paramK), $.smooth)
let d = sma(k, $.paramD)
Stoch([k[0], d[0]], this.specs)`,
        props: { paramK: int, paramD: int, smooth: int },
        calculate: (c, p, call) => {
            const { high, low, close } = c
            const id = `${call(2)}<-stoch(${p.paramK})`
            const lo = c.lowest(low, p.paramK, id + '1')
            const hi = c.highest(high, p.paramK, id + '2')
            const lo2 = c.lowest(low, p.paramK, id + '3')
            const x = c.map(id, i => (100 * (close[i] - lo[i])) / (hi[i] - lo2[i]))
            const k = c.sma(x, p.smooth, call(1))
            return [[[k, c.sma(k, p.paramD, call(3))]]]
        }
    }
}

export default KERNELS
