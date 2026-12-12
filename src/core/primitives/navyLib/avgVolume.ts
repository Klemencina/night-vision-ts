
// Average volume (SMA)

import { eachSma } from './helperFns'

interface Core {
    view: {
        i1: number
        i2: number
    }
    layout: {
        height: number
        indexBased?: boolean
        ti2x: (t: number, i: number) => number
    }
    data: number[][]
    dataSubset: number[][]
    props: {
        config: {
            VOLSCALE: number
        }
    }
}

interface Cnv {
    volScale: number
}

export default function avgVolume(
    ctx: CanvasRenderingContext2D,
    core: Core,
    props: { avgVolumeSMA: number; colorAvgVol: string },
    cnv: Cnv,
    vIndex: number = 5
): void {
    const { data, layout, view } = core
    if (layout.indexBased || !data.length || data[0].length <= vIndex) return
    const { height, ti2x } = layout
    const { volScale } = cnv

    ctx.lineJoin = "round"
    ctx.lineWidth = 0.75
    ctx.strokeStyle = props.colorAvgVol
    ctx.beginPath()

    eachSma(data, vIndex, view.i1, view.i2, props.avgVolumeSMA, (time, value, i) => {
        ctx.lineTo(ti2x(time, i), height - value * volScale)
    })
    ctx.stroke()
}
