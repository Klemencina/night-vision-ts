import { describe, expect, it } from 'vitest'
import { HistorySnapshot, packRows, unpackRows } from '../../src/core/se/rowTransfer'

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

describe('worker history snapshots', () => {
    it('tracks replacements and gaps across block boundaries without accepting unsent mutations', () => {
        const rows = [[0, 1], [60, 2]]
        const packed = packRows(rows, 1)!
        const snapshot = new HistorySnapshot(packed)
        for (let i = 1; i <= 2050; i++) {
            rows.at(-1)![1] += 10
            rows.push([60 + i * 120, i])
            expect(snapshot.update(rows.slice(-2))).toBe(true)
        }
        expect(snapshot.matches(rows)).toBe(true)
        expect(packed.values[3]).toBe(12)
        rows.at(-2)![1]++
        expect(snapshot.update(rows.slice(-2))).toBe(true)
        expect(snapshot.matches(rows)).toBe(false)
        rows.at(-2)![1]--
        expect(snapshot.matches(rows)).toBe(true)
        expect(snapshot.update([[rows.at(-1)![0], 1, 2]])).toBe(false)
    })

    it('bounds retained numeric history per chart', () => {
        const rows = [[0, 1, 2, 3, 4, 5]]
        rows.length = 1_000_000
        expect(HistorySnapshot.fits(rows)).toBe(true)
        rows.length = 1_500_000
        expect(HistorySnapshot.fits(rows)).toBe(false)
    })
})
