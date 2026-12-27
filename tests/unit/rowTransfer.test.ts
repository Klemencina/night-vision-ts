import { describe, expect, it } from 'vitest'
import { changedTail, packCandles, packRows, unpackCandles, unpackRows } from '../../src/core/se/rowTransfer'

describe('numeric worker transfers', () => {
    it.each([2, 4, 5, 6])('round trips %i columns without detaching chart data', width => {
        const rows = Array.from({ length: 2048 }, (_, i) =>
            [1704067200000 + i * 60000, i / 3, 5.2, -3.1, 0, 7].slice(0, width)
        )
        const uniform = packCandles(rows)!
        expect(Object.keys(uniform).sort()).toEqual(['values', 'width'])
        expect(uniform.values.byteLength).toBe(rows.length * width * 8)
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

    it.each([5, 6, 7])('preserves mixed candles starting with %i columns', width => {
        const rows = Array.from({ length: 1024 }, (_, i) =>
            [i, -0, NaN, -Infinity, 4, 5, 6].slice(0, i < 900 ? width : 5 + i % 3)
        )
        const packed = packCandles(rows.map(row => new Proxy(row, {})))!
        for (const i of [900, 901, 902, 1023]) {
            expect(packed.values[i * 8]).toBe(rows[i].length)
            expect(packed.values[i * 8 + 1]).toBe(i)
        }
        const result = unpackCandles(structuredClone(packed, { transfer: [packed.values.buffer] }))
        expect(result).toStrictEqual(rows)
        expect(result[900]).not.toBe(rows[900])
        expect(packRows(rows)).toBeNull()
    })

    it('packs mixed candles starting at 1024 rows', () => {
        const rows = Array.from({ length: 1023 }, (_, i) => [i, 1, 2, 3, 4])
        rows[1].push(5)
        expect(packCandles(rows)).toBeNull()
        rows.push([1023, 1, 2, 3, 4])
        expect(packCandles(rows)?.width).toBe(0)
    })

    it('does not rescan history when the last candle has undefined volume', () => {
        const rows: unknown[] = Array.from({ length: 1024 }, (_, i) => [i, 1, 2, 3, 4])
        let reads = 0
        rows[500] = new Proxy([500, 1, 2, 3, 4], {
            get(row, key) {
                if (key === '0') reads++
                return Reflect.get(row, key)
            }
        })
        rows[1023] = [1023, 1, 2, 3, 4, undefined]
        expect(packCandles(rows)).toBeNull()
        expect(reads).toBe(1)
    })

    it('keeps irregular candles on the clone path even after a width change', () => {
        const rows: unknown[] = Array.from({ length: 1024 }, (_, i) => [i, 1, 2, 3, 4])
        rows[1] = [1, 1, 2, 3, 4, 5]
        const sparse = new Array(6)
        sparse.fill(1, 0, 5)
        for (const value of [undefined, null, '5', {}, [5]]) {
            rows[1023] = [1023, 1, 2, 3, 4, value]
            expect(packCandles(rows)).toBeNull()
        }
        for (const row of [sparse, new Float64Array(6), [1, 2, 3, 4], Array(8).fill(1), null]) {
            rows[1023] = row
            expect(packCandles(rows)).toBeNull()
        }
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
