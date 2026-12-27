import { describe, expect, it } from 'vitest'
import { changedTail, packRows, unpackRows } from '../../src/core/se/rowTransfer'

describe('numeric worker transfers', () => {
    it.each([2, 4, 5, 6])('round trips %i columns without detaching chart data', width => {
        const rows = Array.from({ length: 2048 }, (_, i) =>
            [1704067200000 + i * 60000, i / 3, 5.2, -3.1, 0, 7].slice(0, width)
        )
        rows[0][1] = NaN
        rows[1][1] = -0
        const packed = packRows(new Proxy(rows, {}))!
        const message = structuredClone(packed, { transfer: [packed.values.buffer] })
        const result = unpackRows(message)
        expect(result).toEqual(rows)
        expect(packed.values.byteLength).toBe(0)
        expect(result[2]).not.toBe(rows[2])
        result[2][1]++
        expect(rows[2][1]).toBe(2 / 3)
    })

    it('keeps small, irregular, and nonnumeric data on the structured clone path', () => {
        expect(packRows([])).toBeNull()
        expect(packRows([[1, 2]])).toBeNull()
        const rows: unknown[] = Array.from({ length: 1024 }, (_, i) => [i, i + 1])
        for (const row of [[0, 1, 2], [0, undefined], [0, null], [0, 'label'], null]) {
            rows[500] = row
            expect(packRows(rows)).toBeNull()
        }
    })
})

describe('verified candle updates', () => {
    const rows = [[1, 0, 3], [2, 1, 3], [3, 1, 3]]
    const tail = (next: number[][]) => changedTail(rows, packRows(next, 1)!)

    it('returns only the final revision and later candles, including gaps', () => {
        expect(tail(rows)).toEqual([])
        expect(tail([...rows, [5, 1, 2]])).toEqual([[5, 1, 2]])
        const changes = [[3, 2, 3], [4, 3, 4], [8, 4, 5]]
        expect(tail([...rows.slice(0, 2), ...changes])).toEqual(changes)
    })

    it('refuses shorter histories, earlier corrections, width changes and unordered timestamps', () => {
        for (const next of [
            rows.slice(1), rows.slice(0, 2), rows.map(row => row.slice(0, 2)),
            [[1, -0, 3], ...rows.slice(1)], [rows[0], [2, 1, 4], rows[2]],
            [...rows.slice(0, 2), [4, 1, 3]], [...rows, rows[2]],
            [...rows, [5, 1, 3], [4, 1, 3]], [...rows, [NaN, 1, 3]]
        ]) expect(tail(next)).toBeUndefined()
        const duplicate = [rows[0], ...rows]
        expect(changedTail(duplicate, packRows(duplicate, 1)!)).toBeUndefined()
    })
})
