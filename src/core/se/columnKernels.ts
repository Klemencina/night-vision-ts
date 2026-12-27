// The [UPDATE] sections of shipped indicators, repeated for whole columns.
// After a change of an indicator, make the same change here, or remove its kernel.
// Then update its hash

import type { Columns, Output } from './columns'

/**
 * Hashes of all shipped indicators, see sourceHash(). They were checked to only read
 * prices & write to their own series and overlays, and to be equal to their kernels.
 * With any other text of one of them, the whole chart uses the regular engine
 */
export const SOURCES: Record<string, string> = {
    ALMA: '611-f24e8111',
    ATR: '410-ab2417ea',
    ATRp: '441-f1440b63',
    BB: '641-a118ac48',
    BBW: '555-c6ba6754',
    CCI: '763-57c6c6ef',
    CMO: '602-36e7153c',
    COG: '437-fac6880b',
    DMI: '640-54cfffae',
    EMA: '418-31b8dc36',
    HMA: '418-3b608843',
    Ichimoku: '1634-ff4577b4',
    KC: '665-f4b472fd',
    KCW: '644-298b701f',
    MACD: '1023-e375e75a',
    MFI: '969-69667f26',
    MOM: '439-8114991f',
    Ribbon: '624-6af1b69a',
    ROC: '436-91be23be',
    RSI: '569-d65d7678',
    SAR: '557-8ef2cf88',
    SMA: '418-671ccb71',
    Stoch: '791-a68f942c',
    SWMA: '360-3b39ccb8',
    TSI: '665-6d11b751',
    VWMA: '420-e5d4ed65',
    WilliamsR: '923-2c3473c3'
}

export interface Kernel {
    /** Props used by the script. Other values are left to the regular engine */
    props: Record<string, (x: unknown) => boolean>
    /** call(n) is the id of the n-th std call in the script */
    calculate: (c: Columns, p: any, call: (n: number) => string) => Output[]
}

const int = (x: unknown) => Number.isInteger(x) && (x as number) > 0
const num = (x: unknown) => Number.isFinite(x)

const KERNELS: Record<string, Kernel> = {
    ATR: {
        props: { length: int },
        calculate: (c, p, call) => [[[c.atr(p.length, call(1))]]]
    },
    BB: {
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
        props: { length: int },
        calculate: (c, p, call) => [[[c.ema(c.close, p.length, call(1))]]]
    },
    MACD: {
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
        props: { length: int },
        calculate: (c, p, call) => [[[c.sma(c.close, p.length, call(1))]]]
    },
    Stoch: {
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
