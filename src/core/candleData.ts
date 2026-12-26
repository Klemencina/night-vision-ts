import Utils from '../stuff/utils'

/** Unix timestamp in milliseconds, followed by OHLC and optional volume. */
export type Candle =
    | readonly [timestamp: number, open: number, high: number, low: number, close: number]
    | readonly [
          timestamp: number,
          open: number,
          high: number,
          low: number,
          close: number,
          volume: number
      ]

export interface SetSeriesOptions {
    /** Reset to the default visible range. Defaults to true. */
    resetRange?: boolean
}

export function copyCandle(row: Candle): number[] {
    if (!Array.isArray(row) || (row.length !== 5 && row.length !== 6)) {
        throw new TypeError('A candle must contain [timestamp, open, high, low, close, volume?]')
    }
    const copy = row.length === 6
        ? [row[0], row[1], row[2], row[3], row[4], row[5]]
        : [row[0], row[1], row[2], row[3], row[4]]
    for (let i = 0; i < copy.length; i++) {
        if (!Number.isFinite(copy[i])) throw new TypeError('Candle values must be finite numbers')
    }
    const high = copy[2]
    const low = copy[3]
    if (low > copy[1] || low > copy[4] || high < copy[1] || high < copy[4]) {
        throw new RangeError('Candle high and low must contain its open and close')
    }
    if (copy.length === 6 && copy[5] < 0) {
        throw new RangeError('Candle volume cannot be negative')
    }
    return copy
}

export function copySeries(rows: readonly Candle[]): number[][] {
    if (!Array.isArray(rows)) throw new TypeError('Series must be an array of candles')
    const copy = new Array<number[]>(rows.length)
    for (let i = 0; i < rows.length; i++) {
        const candle = copyCandle(rows[i])
        if (i && candle[0] <= copy[i - 1][0]) {
            throw new RangeError('Series timestamps must be strictly increasing')
        }
        copy[i] = candle
    }
    return copy
}

/** Default indicator precision uses the last 100 candles at script initialization. */
export function candlePrecision(data: number[][]): number {
    let max = 0
    for (let i = Math.max(0, data.length - 100); i < data.length; i++) {
        for (let k = 1; k < 5; k++) max = Math.max(max, Utils.numberLR(data[i][k])[1])
    }
    return max
}
