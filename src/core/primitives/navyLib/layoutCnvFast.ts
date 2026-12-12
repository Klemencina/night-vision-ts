// Calculations for candles & volume overlays

// import Utils from '../../../stuff/utils'
import Const from '../../../stuff/constants'
import math from '../../../stuff/math'

const HPX = Const.HPX

interface Core {
    props: {
        config: {
            CANDLEW: number
            VOLSCALE?: number
        }
        interval: number
    }
    data: number[][]
    dataSubset: number[][]
    layout: {
        ti2x: (t: number, i: number) => number
        height: number
        scaleSpecs: {
            log?: boolean
        }
        A: number
        B: number
        pxStep: number
        indexBased?: boolean
    }
    view: {
        i1: number
        i2: number
    }
}

export interface CandleData {
    x: number
    w: number
    o: number
    h: number
    l: number
    c: number
    green: boolean
    src: number[]
}

export interface VolumeData {
    x1: number
    x2: number
    h: number
    green: boolean
    src: number[]
}

// Calulate positions & sizes for candles (if $c),
// volume bars (if $v), or both by default
export default function layoutCnvFast(
    core: Core,
    $c: boolean = true,
    $v: boolean = true,
    vIndex: number = 5,
    dirIndex?: number,
    vScale?: number
): {
    upBodies: CandleData[]
    upWicks: CandleData[]
    dwBodies: CandleData[]
    dwWicks: CandleData[]
    upVolbars: VolumeData[]
    dwVolbars: VolumeData[]
    maxVolume: number
    volScale: number
} {
    let config = core.props.config
    let interval = core.props.interval
    let data = core.data
    let ti2x = core.layout.ti2x
    let layout = core.layout
    let view = core.view
    let ls = layout.scaleSpecs.log

    let upBodies: CandleData[] = []
    let dwBodies: CandleData[] = []
    let upWicks: CandleData[] = []
    let dwWicks: CandleData[] = []
    let upVolbars: VolumeData[] = []
    let dwVolbars: VolumeData[] = []

    // The volume bar height is determined as a percentage of
    // the chart's height (VOLSCALE)

    let maxv = 0
    let vs = 0
    let hasVolume = core.dataSubset.length > 0 && core.dataSubset[0].length > vIndex
    let showVolume = $v && hasVolume
    if (showVolume) {
        let volScale = vScale ?? config.VOLSCALE
        maxv = maxVolume(core.dataSubset, vIndex)
        vs = maxv > 0 ? ((volScale ?? 0) * layout.height) / maxv : 0
    }
    var x1: number = 0,
        x2: number = 0,
        mid: number,
        prev: number | undefined = undefined
    let { A, B, pxStep } = layout
    let w = pxStep * config.CANDLEW

    let splitter = pxStep > 5 ? 1 : 0

    // A & B are current chart transformations:
    // A === scale,  B === Y-axis shift
    for (var i = view.i1, n = view.i2; i <= n; i++) {
        let p = data[i]
        let green = dirIndex ? p[dirIndex] > 0 : p[4] >= p[1]
        mid = ti2x(p[0], i) + 1

        // Clear volume bar if there is a time gap
        if (!layout.indexBased && data[i - 1] && p[0] - data[i - 1][0] > interval) {
            prev = undefined
        }

        if ($c) {
            let candle: CandleData = ls
                ? {
                      x: mid,
                      w: w,
                      o: Math.floor(math.log(p[1]) * A + B),
                      h: Math.floor(math.log(p[2]) * A + B),
                      l: Math.floor(math.log(p[3]) * A + B),
                      c: Math.floor(math.log(p[4]) * A + B),
                      green: green,
                      src: p
                  }
                : {
                      x: mid,
                      w: w,
                      o: Math.floor(p[1] * A + B),
                      h: Math.floor(p[2] * A + B),
                      l: Math.floor(p[3] * A + B),
                      c: Math.floor(p[4] * A + B),
                      green: green,
                      src: p
                  }
            if (green) {
                upBodies.push(candle)
                upWicks.push(candle)
            } else {
                dwBodies.push(candle)
                dwWicks.push(candle)
            }
        }

        if (showVolume) {
            x1 = prev || Math.floor(mid - pxStep * 0.5)
            x2 = Math.floor(mid + pxStep * 0.5) + HPX
            let volbar: VolumeData = {
                x1: x1,
                x2: x2,
                h: p[vIndex] * vs,
                green: green,
                src: p
            }
            if (green) {
                upVolbars.push(volbar)
            } else {
                dwVolbars.push(volbar)
            }
        }

        prev = x2 + splitter
    }

    return {
        upBodies,
        upWicks,
        dwBodies,
        dwWicks,
        upVolbars,
        dwVolbars,
        maxVolume: maxv,
        volScale: vs
    }
}

function maxVolume(data: number[][], index: number): number {
    let max = 0
    for (var i = 0; i < data.length; i++) {
        let val = data[i][index]
        if (val > max) max = val
    }
    return max
}
