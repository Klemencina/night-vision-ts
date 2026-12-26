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
