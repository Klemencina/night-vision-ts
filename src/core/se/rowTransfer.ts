// Worker messages can transfer a fresh numeric buffer without cloning every row.
// The caller and the script engine both keep their original, mutable arrays.
interface PackedRows {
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

// Compare with the worker's own history. No hash collisions or persistent
// client copy, even when a caller changed a candle in place between ticks.
export function matchesRows(rows: number[][], { width, values }: PackedRows): boolean {
    if (rows.length * width !== values.length) return false
    let offset = 0
    for (const row of rows) {
        if (row.length !== width) return false
        for (let j = 0; j < width; j++) {
            if (!Object.is(row[j], values[offset++])) return false
        }
    }
    return true
}

// A live update can revise the last candle and append later candles. Earlier
// changes, including corrections made in place, require a historical run.
export function changedTail(rows: number[][], { width, values }: PackedRows): number[][] | undefined {
    if (!rows.length || rows.length * width > values.length) return
    let start = rows.length * width
    let previous = -Infinity
    for (let offset = 0; offset < values.length; offset += width) {
        const time = values[offset]
        if (!Number.isFinite(time) || time <= previous) return
        previous = time
        const i = offset / width
        if (i >= rows.length) continue
        const row = rows[i]
        if (row.length !== width || !Object.is(row[0], time)) return
        for (let j = 1; j < width; j++) {
            if (Object.is(row[j], values[offset + j])) continue
            if (i !== rows.length - 1) return
            start = offset
        }
    }
    return unpackRows({ width, values: values.subarray(start) })
}

// Try the usual transfer first. Keep its hot loop and indicator output unchanged.
export function packCandles(rows: unknown): PackedRows | null {
    const packed = packRows(rows)
    if (packed || !Array.isArray(rows) || rows.length < 1024) return packed
    if (!Array.isArray(rows[0]) || rows[0].length < 5 || rows[0].length > 7) return null

    // A missing value on the live candle would otherwise trigger a second scan.
    const last = rows[rows.length - 1]
    if (!Array.isArray(last) || last.length < 5 || last.length > 7) return null
    for (let j = 0; j < last.length; j++) {
        if (typeof last[j] !== 'number') return null
    }

    // Reserve one length and up to seven numbers per candle. Store lengths
    // explicitly because every numeric value, including NaN, is valid data.
    const values = new Float64Array(rows.length * 8)
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (!Array.isArray(row)) return null
        const length = row.length
        if (length !== 5 && length !== 6 && length !== 7) return null
        let offset = i * 8
        values[offset++] = length
        for (let j = 0; j < length; j++) {
            const value = row[j]
            if (typeof value !== 'number') return null
            values[offset++] = value
        }
    }
    return { width: 0, values }
}

export function unpackCandles(packed: PackedRows): number[][] {
    if (packed.width !== 0) return unpackRows(packed)
    const { values } = packed
    const rows = new Array<number[]>(values.length / 8)
    for (let i = 0; i < rows.length; i++) {
        let offset = i * 8
        const length = values[offset++]
        const row = new Array<number>(length)
        for (let j = 0; j < length; j++) row[j] = values[offset++]
        rows[i] = row
    }
    return rows
}
