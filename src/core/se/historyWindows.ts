// Mean & standard deviation of closing prices during a historical calculation.
// All candles are known there, so windows of 4 adjacent candles are scanned side by
// side. Each one adds the same values in the same order as sma() & stdev() do,
// which gives exactly the same result

const WIDTH = 4
const MIN_LEN = 32 // No gain for shorter windows

interface Block {
    iter: number // Candle of the first window
    means: Float64Array
    devs: Float64Array
    hasDevs: boolean
}

export default class HistoryWindows {
    rows: number[][]
    start: number
    closes: Float64Array | null | undefined // null: some of the prices aren't numbers
    blocks: Map<number, Block>

    constructor(rows: number[][], start: number) {
        this.rows = rows
        this.start = start
        this.blocks = new Map()
    }

    // Both return undefined when the regular scan should be used
    mean(iter: number, len: number): number | undefined {
        const block = this.block(iter, len)
        return block && block.means[iter - block.iter]
    }

    dev(iter: number, len: number): number | undefined {
        const block = this.block(iter, len)
        if (!block) return undefined
        if (!block.hasDevs) this.scanDevs(this.closes!, block, len)
        return block.devs[iter - block.iter]
    }

    block(iter: number, len: number): Block | undefined {
        let block = this.blocks.get(len)
        if (block && iter >= block.iter && iter < block.iter + WIDTH) return block
        // Warm-up (regular scans also set the buffer size of the series) & the last candles
        if (!Number.isInteger(len) || len < MIN_LEN || iter < len) return undefined
        if (this.start + iter + WIDTH > this.rows.length) return undefined
        if (this.closes === undefined) this.closes = this.copy()
        if (!this.closes) return undefined
        if (!block) {
            const [means, devs] = [new Float64Array(WIDTH), new Float64Array(WIDTH)]
            this.blocks.set(len, (block = { iter, means, devs, hasDevs: false }))
        }
        block.iter = iter
        block.hasDevs = false
        this.scanMeans(this.closes, block, len)
        return block
    }

    copy(): Float64Array | null {
        const { rows, start } = this
        const closes = new Float64Array(rows.length - start)
        for (let i = 0; i < closes.length; i++) {
            const x = rows[start + i][4]
            if (typeof x !== 'number') return null
            closes[i] = x
        }
        return closes
    }

    scanMeans(x: Float64Array, { iter, means }: Block, len: number): void {
        let a = 0, b = 0, c = 0, d = 0
        for (let i = iter, end = iter - len; i > end; i--) {
            a += x[i]
            b += x[i + 1]
            c += x[i + 2]
            d += x[i + 3]
        }
        means[0] = a / len
        means[1] = b / len
        means[2] = c / len
        means[3] = d / len
    }

    scanDevs(x: Float64Array, block: Block, len: number): void {
        const { iter, means, devs } = block
        const ma = means[0], mb = means[1], mc = means[2], md = means[3]
        let a = 0, b = 0, c = 0, d = 0
        for (let i = iter, end = iter - len; i > end; i--) {
            const da = x[i] - ma
            const db = x[i + 1] - mb
            const dc = x[i + 2] - mc
            const dd = x[i + 3] - md
            a += da * da
            b += db * db
            c += dc * dc
            d += dd * dd
        }
        devs[0] = Math.sqrt(a / len)
        devs[1] = Math.sqrt(b / len)
        devs[2] = Math.sqrt(c / len)
        devs[3] = Math.sqrt(d / len)
        block.hasDevs = true
    }
}
