// Worker messages can transfer a fresh numeric buffer without cloning every row.
// The caller and the script engine both keep their original, mutable arrays.
export interface PackedRows {
    width: number
    values: Float64Array<ArrayBuffer>
}

export function packRows(rows: unknown, minimum = 1024): PackedRows | null {
    // Small updates are cheaper to clone. The common formats run from a
    // timestamp and a single value to six-column OHLCV history.
    if (!Array.isArray(rows) || rows.length < minimum || !Array.isArray(rows[0])) return null
    const width = rows[0].length
    if (width < 2 || width > 6) return null
    const values = new Float64Array(rows.length * width)
    let offset = 0
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (!Array.isArray(row) || row.length !== width) return null
        for (let j = 0; j < width; j++) {
            const value = row[j]
            if (typeof value !== 'number') return null
            values[offset++] = value
        }
    }
    return { width, values }
}

export function unpackRows({ width, values }: PackedRows): number[][] {
    const rows = new Array<number[]>(values.length / width)
    let offset = 0
    for (let i = 0; i < rows.length; i++) {
        const row = new Array<number>(width)
        for (let j = 0; j < width; j++) row[j] = values[offset++]
        rows[i] = row
    }
    return rows
}

// Reuse the returned upload buffer. Grow in small blocks so the first append
// to a million-row chart never has to copy the original history.
const snapshotLimit = 64 * 1024 * 1024
const blockRows = 1024

export class HistorySnapshot {
    private blocks: Float64Array[]
    private used: number
    private width: number

    constructor({ width, values }: PackedRows) {
        this.width = width
        this.blocks = [values]
        this.used = values.length
    }

    static fits(rows: number[][]): boolean {
        return rows?.length >= 2 && Array.isArray(rows[0]) &&
            rows.length * rows[0].length * Float64Array.BYTES_PER_ELEMENT <= snapshotLimit
    }

    // Mirror ScriptEngine.update: ignore older candles, replace the current
    // candle, then append newer ones. Never copy unsent history into the base.
    update(candles: number[][]): boolean {
        const width = this.width
        let block = this.blocks.at(-1)!
        for (const row of candles) {
            if (!Array.isArray(row) || row.length !== width || !Number.isFinite(row[0])) return false
            const last = block[this.used - width]
            if (!Number.isFinite(last)) return false
            if (row[0] < last) continue
            if (row[0] > last) {
                if (this.used === block.length) {
                    const bytes = this.blocks[0].byteLength + this.blocks.length * blockRows * width * 8
                    if (bytes > snapshotLimit) return false
                    block = new Float64Array(blockRows * width)
                    this.blocks.push(block)
                    this.used = 0
                }
                this.used += width
            }
            for (let j = 0; j < width; j++) {
                if (typeof row[j] !== 'number') return false
                block[this.used - width + j] = row[j]
            }
        }
        return true
    }

    matches(rows: number[][]): boolean {
        let i = 0
        for (const block of this.blocks) {
            const end = block === this.blocks.at(-1) ? this.used : block.length
            for (let offset = 0; offset < end;) {
                const row = rows[i++]
                if (!Array.isArray(row) || row.length !== this.width) return false
                for (let j = 0; j < this.width; j++) {
                    if (!Object.is(row[j], block[offset++])) return false
                }
            }
        }
        return i === rows.length
    }
}
