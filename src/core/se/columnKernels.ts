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
const bool = (x: unknown) => typeof x === 'boolean'

const KERNELS: Record<string, Kernel> = {
    ALMA: {
        props: { length: int, offset: num, sigma: num },
        calculate: (c, p, call) => {
            const { length: len, offset, sigma } = p
            const m = Math.floor(offset * (len - 1))
            const s = len / sigma
            const weights: number[] = []
            let norm = 0
            for (let i = 0; i < len; i++) {
                weights.push(Math.exp((-1 * Math.pow(i - m, 2)) / (2 * Math.pow(s, 2))))
                norm = norm + weights[i]
            }
            return [[[c.map(`${call(1)}<-alma(${len},${offset},${sigma})`, i => {
                let sum = 0
                for (let k = 0; k < len; k++) sum = sum + c.close[i - (len - k - 1)] * weights[k]
                return sum / norm
            })]]]
        }
    },
    ATR: {
        props: { length: int },
        calculate: (c, p, call) => [[[c.atr(p.length, call(1))]]]
    },
    ATRp: {
        props: { length: int },
        calculate: (c, p, call) => {
            const atr = c.atr(p.length, call(1))
            return [[[c.temp(0, i => atr[i] * (100 / c.close[i]))]]]
        }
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
    BBW: {
        props: { length: int, stddev: num },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-bbw(${p.length},${p.stddev})`
            const basis = c.sma(c.close, p.length, id)
            const dev = c.stdev(c.close, p.length, id)
            return [[[c.map(id, i => (2 * (dev[i] * p.stddev)) / basis[i])]]]
        }
    },
    CCI: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { close } = c
            const len = p.length
            const id = `${call(1)}<-cci(${len})`
            const ma = c.sma(close, len, id)
            const mean = c.sma(close, len, `${id}<-dev(${len})`)
            const dev = c.map(`${id}<-dev(${len})`, i => {
                let sum = 0
                for (let j = i, last = i - len; j > last; j--) sum += Math.abs(close[j] - mean[i])
                return sum / len
            })
            return [[[c.map(id, i => (close[i] - ma[i]) / (0.015 * dev[i]))]]]
        }
    },
    CMO: {
        props: { length: int },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-cmo(${p.length})`
            const mom = c.change(c.close, 1, id)
            const g = c.map(id + 'g', i => (mom[i] >= 0 ? mom[i] : 0.0))
            const l = c.map(id + 'l', i => (mom[i] >= 0 ? 0.0 : -mom[i]))
            const sm1 = c.sum(g, p.length, id + '1')
            const sm2 = c.sum(l, p.length, id + '2')
            return [[[c.map(id, i => (100 * (sm1[i] - sm2[i])) / (sm1[i] + sm2[i]))]]]
        }
    },
    COG: {
        props: { length: int },
        calculate: (c, p, call) => {
            const id = `${call(1)}<-cmo(${p.length})`
            const sum = c.sum(c.close, p.length, id)
            return [[[c.map(id, i => {
                let num = 0
                for (let k = 0; k < p.length; k++) num += c.close[i - k] * (k + 1)
                return -num / sum[i]
            })]]]
        }
    },
    DMI: {
        props: { length: int, smooth: int },
        calculate: (c, p, call) => {
            const { length: len, smooth } = p
            const id = `${call(1)}<-dmi(${len},${smooth})`
            const up = c.change(c.high, 1, id + '1')
            const fall = c.change(c.low, 1, id + '2')
            const down = c.map(`${id}<-neg`, i => -fall[i])
            const plusDM = c.map(id + '3', i => 100 * (up[i] > down[i] && up[i] > 0 ? up[i] : 0))
            const minusDM = c.map(id + '4', i => 100 * (down[i] > up[i] && down[i] > 0 ? down[i] : 0))
            const trur = c.rma(c.tr(id), len, id + '5')
            const plus = c.div(c.rma(plusDM, len, id + '6'), trur, id + '8')
            const minus = c.div(c.rma(minusDM, len, id + '7'), trur, id + '9')
            const sum = c.map(`${id}10<-add`, i => plus[i] + minus[i])
            const dx = c.map(id + '11', i =>
                (100 * Math.abs(plus[i] - minus[i])) / (sum[i] === 0 ? 1 : sum[i]))
            return [[[c.rma(dx, smooth, id + '12'), plus, minus]]]
        }
    },
    EMA: {
        props: { length: int },
        calculate: (c, p, call) => [[[c.ema(c.close, p.length, call(1))]]]
    },
    HMA: {
        props: { length: int },
        calculate: (c, p, call) => {
            const len = p.length
            const id = `${call(1)}<-hma(${len})`
            const half = c.wma(c.close, Math.floor(len / 2), id + '1')
            const a = c.map(`${id}<-mult`, i => half[i] * 2)
            const b = c.wma(c.close, len, id + '2')
            const delt = c.sub(a, b, id + '3')
            return [[[c.wma(delt, Math.round(Math.sqrt(len)), id + '4')]]]
        }
    },
    Ichimoku: {
        props: { convLength: int, baseLength: int, laggingLength: int, displacement: int },
        calculate: (c, p, call) => {
            const donchian = (len: number, id: string) => {
                const lo = c.lowest(c.low, len, call(3))
                const hi = c.highest(c.high, len, call(4))
                return c.map(id, i => (0 + lo[i] + hi[i]) / 2)
            }
            const conversion = donchian(p.convLength, '1')
            const base = donchian(p.baseLength, '2')
            const lead1 = c.map(call(5), i => (0 + conversion[i] + base[i]) / 2)
            const lead2 = donchian(p.laggingLength, '3')
            const lagging = c.map(call(7), i => c.close[i])
            return [
                [[lead1, lead2], p.displacement - 1],
                [[conversion, base]],
                [[lagging], -p.displacement + 1]
            ]
        }
    },
    KC: {
        props: { length: int, mult: num, trueRange: bool },
        calculate: (c, p, call) => {
            const [m, h, l] = c.kc(c.close, p.length, p.mult, p.trueRange, call(1))
            return [[[h, m, l]]]
        }
    },
    KCW: {
        props: { length: int, mult: num, trueRange: bool },
        calculate: (c, p, call) => {
            const { length: len, mult, trueRange } = p
            const [m, h, l] = c.kc(c.close, len, mult, trueRange, 'kcw')
            return [[[c.map(`${call(1)}<-kcw(${len},${mult},${trueRange})`, i => (h[i] - l[i]) / m[i])]]]
        }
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
    MFI: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { high, low, close, vol } = c
            const src = c.map(call(1), i => (high[i] + low[i] + close[i]) / 3)
            const id = `${call(2)}<-mfi(${p.length})`
            const ch = c.change(src, 1, id + '1')
            const up = c.map(`${id}2<-mult`, i => vol[i] * (ch[i] <= 0.0 ? 0.0 : src[i]))
            const down = c.map(`${id}3<-mult`, i => vol[i] * (ch[i] >= 0.0 ? 0.0 : src[i]))
            const upper = c.sum(up, p.length, id + '4')
            const lower = c.sum(down, p.length, id + '5')
            const ratio = c.div(upper, lower, `${id}6<-rsi(x,y)`)
            const rsi = c.map(`${id}6<-rsi(x,y)5`, i => 100 - 100 / (1 + ratio[i]))
            return [[[c.map(id, i => rsi[i])]]]
        }
    },
    MOM: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { close } = c
            return [[[c.map(`${call(1)}<-mom(${p.length})`, i => close[i] - close[i - p.length])]]]
        }
    },
    Ribbon: {
        props: { start: int, number: int, step: int },
        calculate: (c, p, call) => {
            const lines = []
            for (let i = 0; i < p.number; i++) {
                lines.push(c.ema(c.close, p.start + i * p.step, call(1)))
            }
            return [[lines]]
        }
    },
    ROC: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { close } = c
            const len = p.length
            return [[[c.map(`${call(1)}<-roc(${len})`, i =>
                (100 * (close[i] - close[i - len])) / close[i - len])]]]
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
    SAR: {
        props: { start: num, inc: num, max: num },
        calculate: (c, p, call) => {
            const { high, low } = c
            const { start, inc, max } = p
            const id = `${call(1)}<-sar(${start},${inc},${max})`
            const out = c.col(id + '1')
            const pos = c.col(id + '2')
            const maxMin = c.col(id + '3')
            const acc = c.col(id + '4')
            for (let i = c.pad, end = i + c.n; i < end; i++) {
                const prev = out[i - 1]
                let up = pos[i - 1]
                let m = maxMin[i - 1]
                let a = acc[i - 1]
                let y: number | undefined
                if (up === 1) {
                    if (high[i] > m) {
                        m = high[i]
                        a = Math.min(a + inc, max)
                    }
                    if (low[i] <= prev) {
                        up = -1
                        y = m
                        m = low[i]
                        a = start
                    }
                } else {
                    if (low[i] < m) {
                        m = low[i]
                        a = Math.min(a + inc, max)
                    }
                    if (high[i] >= prev) {
                        up = 1
                        y = m
                        m = high[i]
                        a = start
                    }
                }
                if (y === undefined) {
                    y = prev + a * (m - prev)
                    // The tick size of sar() is 0, but it makes -0 of a high price 0
                    if (up === 1 && y >= low[i]) y = low[i] - 0
                    if (up === -1 && y <= high[i]) y = high[i] + 0
                }
                out[i] = y
                pos[i] = up
                maxMin[i] = m
                acc[i] = a
            }
            return [[[out]]]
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
    },
    SWMA: {
        props: {},
        calculate: (c, _p, call) => {
            const { close } = c
            return [[[c.map(`${call(1)}<-swma`, i =>
                close[i - 3] * (1 / 6) + close[i - 2] * (2 / 6) +
                close[i - 1] * (2 / 6) + close[i] * (1 / 6))]]]
        }
    },
    TSI: {
        props: { long: int, short: int, signal: int },
        calculate: (c, p, call) => {
            const { long, short, signal } = p
            const id = `${call(1)}<-tsi(${short},${long})`
            const m = c.change(c.close, 1, id + '0')
            const abs = c.map(id + '1', i => Math.abs(m[i]))
            const a = c.ema(c.ema(m, long, id + '1'), short, id + '2')
            const b = c.ema(c.ema(abs, long, id + '3'), short, id + '4')
            const val = c.map(id, i => a[i] / b[i])
            const sig = c.ema(val, signal, call(2))
            return [[[c.temp(0, i => val[i] * 100), c.temp(1, i => sig[i] * 100)]]]
        }
    },
    VWMA: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { close, vol } = c
            const id = `${call(1)}<-vwma(${p.length})`
            const sxv = c.map(id + '1', i => close[i] * vol[i])
            const a = c.sma(sxv, p.length, id + '2')
            const b = c.sma(vol, p.length, id + '3')
            return [[[c.map(id + '4', i => a[i] / b[i])]]]
        }
    },
    WilliamsR: {
        props: { length: int },
        calculate: (c, p, call) => {
            const { high, low, close } = c
            const id = `${call(1)}<-wpr(${p.length})`
            const hh = c.highest(high, p.length, id)
            const ll = c.lowest(low, p.length, id)
            return [[[c.map(id, i => -((hh[i] - close[i]) / (hh[i] - ll[i])) * 100)]]]
        }
    }
}

export default KERNELS
