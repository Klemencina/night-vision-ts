import type { CandleData, VolumeData } from './layoutCnvFast'
import candleBody from './candleBody'
import candleWick from './candleWick'
import Const from '../../../stuff/constants'

// One-pixel hairlines blend at intersections. Wider strokes cover their union
// once. At integer HiDPI scales we can fill that union on exact pixel edges.
function canMerge(ctx: CanvasRenderingContext2D): boolean {
    const scale = ctx.getTransform().a
    // Some browsers round translucent fills and strokes differently when
    // the layer also has an opacity.
    return ctx.globalAlpha === 1 && scale >= 2 && Number.isInteger(scale)
}

export function drawPriceBars(
    ctx: CanvasRenderingContext2D,
    bars: CandleData[],
    color: string,
    wick: boolean
): void {
    if (!bars.length) return
    const width = wick ? 1 : Math.max(bars[0].w, 1)
    ctx.lineWidth = width
    ctx.strokeStyle = color
    ctx.beginPath()
    if (width > 1 || !canMerge(ctx)) {
        const draw = wick ? candleWick : candleBody
        for (const bar of bars) draw(ctx, bar)
    } else {
        ctx.fillStyle = ctx.strokeStyle
        for (let i = 0; i < bars.length; ) {
            const bar = bars[i++]
            const x = bar.x
            let top = wick ? bar.h : Math.min(bar.o, bar.c) - 1
            let bottom = wick ? bar.l : Math.max(bar.o, bar.c)
            let split = false
            while (i < bars.length && bars[i].x === x) {
                const next = bars[i++]
                const y1 = wick ? next.h : Math.min(next.o, next.c) - 1
                const y2 = wick ? next.l : Math.max(next.o, next.c)
                if (y1 <= bottom && y2 >= top) {
                    top = Math.min(top, y1)
                    bottom = Math.max(bottom, y2)
                } else {
                    // A later span may bridge this gap. Stroke the entire column
                    // in one path so translucent colors never stack.
                    ctx.moveTo(x - 1, top)
                    ctx.lineTo(x - 1, bottom)
                    split = true
                    top = y1
                    bottom = y2
                }
            }
            if (split) {
                ctx.moveTo(x - 1, top)
                ctx.lineTo(x - 1, bottom)
            } else {
                ctx.fillRect(x - 1.5, top, 1, bottom - top)
            }
        }
    }
    ctx.stroke()
}

export function drawVolumeBars(
    ctx: CanvasRenderingContext2D,
    bars: VolumeData[],
    color: string,
    height: number
): void {
    if (!bars.length) return
    // A single stroke uses the last line width set on the path.
    const last = bars[bars.length - 1]
    ctx.lineWidth = Math.max(1, last.x2 - last.x1 + Const.HPX)
    ctx.strokeStyle = color
    ctx.beginPath()
    const scale = ctx.getTransform().a
    // At odd scales, half-pixel edges need the original stroke antialiasing.
    if (ctx.globalAlpha === 1 && ctx.lineWidth === 1 && scale >= 2 && scale % 2 === 0) {
        if (fillVolumeColumns(ctx, bars, height, scale)) return
    }
    for (const bar of bars) {
        const x = (bar.x1 + bar.x2) * 0.5
        ctx.moveTo(x, height - bar.h)
        ctx.lineTo(x, height)
    }
    ctx.stroke()
}

// All bars in the path share a baseline and a color. Only the tallest
// bar in each device pixel column is visible.
function fillVolumeColumns(
    ctx: CanvasRenderingContext2D,
    bars: VolumeData[],
    height: number,
    scale: number
): boolean {
    const columns = new Float64Array(ctx.canvas.width)
    for (const { x1, x2, h } of bars) {
        if (!Number.isFinite(h) || h < 0) return false
        const left = (x1 + x2 - 1) * scale * 0.5
        if (left + scale <= 0 || left >= columns.length) continue
        // A bar after a time gap can start between device pixels. Let the
        // browser antialias the original strokes together in that case.
        if (!Number.isInteger(left)) return false
        const right = Math.min(columns.length, left + scale)
        for (let i = Math.max(0, left); i < right; i++) {
            if (h > columns[i]) columns[i] = h
        }
    }

    ctx.fillStyle = ctx.strokeStyle
    // Keep each flat run in its own subpath. WebKit antialiases a single
    // stepped outline differently at the corners.
    for (let i = 0; i < columns.length; ) {
        const first = i
        const h = columns[i++]
        while (i < columns.length && columns[i] === h) i++
        if (!h) continue
        ctx.moveTo(first / scale, height)
        ctx.lineTo(first / scale, height - h)
        ctx.lineTo(i / scale, height - h)
        ctx.lineTo(i / scale, height)
    }
    ctx.fill()
    return true
}
