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

const KERNELS: Record<string, Kernel> = {
    SMA: {
        update: 'Spline(sma(close, $props.length), this.specs)',
        props: { length: int },
        calculate: (c, p, call) => [[[c.sma(c.close, p.length, call(1))]]]
    }
}

export default KERNELS
