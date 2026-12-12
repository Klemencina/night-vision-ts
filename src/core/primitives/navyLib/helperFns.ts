
// Collection of math function for overlay-API

export function fastSma(
    data: number[][],
    di: number,
    i0: number,
    iN: number,
    length: number
): number[][] {
    const out: number[][] = []
    eachSma(data, di, i0, iN, length, (time, value) => out.push([time, value]))
    return out
}

// Draw a moving average without allocating a row per visible point.
export function eachSma(
    data: number[][],
    di: number,
    i0: number,
    iN: number,
    length: number,
    visit: (time: number, value: number, index: number) => void
): void {
    if (!Number.isInteger(length) || length < 1) return
    let acc = 0
    const mult = 1 / length
    const start = Math.max(i0 - length, 0)
    for (let i = start; i <= iN; i++) {
        acc += data[i][di]
        if (i >= start + length) acc -= data[i - length][di]
        if (i >= start + length - 1) visit(data[i][0], acc * mult, i)
    }
}

// Return candle color depending on the direction
export function candleColor(
    props: { colorBodyUp: string; colorBodyDw: string },
    candle: number[] = []
): string {
    if (candle[4] >= candle[1]) {
        return props.colorBodyUp
    } else {
        return props.colorBodyDw
    }
}

// TODO: work with colors & opacity


export function rescaleFont(fontString: string, newSize: number): string {
    let pair = fontString.split('px')
    return newSize + 'px' + pair[1]
}
