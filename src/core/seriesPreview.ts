import layoutFn from './layoutFn'
import layoutCnv from './primitives/navyLib/layoutCnvFast'
import { drawPriceBars, drawVolumeBars } from './primitives/navyLib/drawCandles'
import avgVolume from './primitives/navyLib/avgVolume'

// Only the first SMA windows can include prices outside the visible candles.
// Skip the preview if the indicator could expand the automatic scale.
function fitsScale(pane: any, main: any, high: number, low: number): boolean {
    const { data, dataView: { i1, i2 } } = main
    return pane.scripts.every((script: any) => {
        const length = script.props.length ?? 12
        if (script.type !== 'SMA' || !Number.isInteger(length) || length < 1 || length > 200) return false
        for (let i = Math.max(i1, length - 1); i <= i2 && i < i1 + length - 1; i++) {
            let sum = 0
            for (let j = 0; j < length; j++) sum += data[i - j][4]
            if (sum / length > high || sum / length < low) return false
        }
        return true
    })
}

// Draw built-in candles without constructing overlays or touching the live layout,
// indicator rows, legend, input handlers or canvases used by chart exports.
export function previewSeries(hub: any, meta: any, props: any, layout: any, prepend: boolean) {
    const root = document.getElementById(props.id)
    const main = hub.mainOv
    const panes = hub.panes()
    const pane = panes[0]
    const grid = layout?.main
    const dpr = Math.max(1, window.devicePixelRatio)
    if (!root || !grid || hub.mainPaneId !== 0 || grid.scaleSpecs.log || hub.se.chart.scripts.length ||
        main.type !== 'Candles' || main.indexOffset || main.props.avgVolumeSMA > 2000 || main.settings.display === false || main.settings.opacity != null ||
        main.props.fixedMin != null || main.props.fixedMax != null || main.settings.scale ||
        !main.dataSubset.length || main.dataSubset.length > 2000 ||
        grid.width * grid.height * dpr * dpr > 8 * 1024 * 1024 ||
        panes.length !== layout.grids.length || layout.indexBased !== hub.indexBased ||
        panes.some((p: any, i: number) => p.settings.height !== layout.grids[i].settings.height ||
            p.settings.logScale || p.settings.scales || p.overlays.some((o: any) => o !== main && !o.prod)) ||
        pane.scripts.length > 1 || pane.overlays.some((o: any) => o !== main &&
            (o.type !== 'Spline' || o.settings.scale || o.settings.opacity != null ||
             o.props.fixedMin != null || o.props.fixedMax != null || o.dataSubset.length > 2000))) return

    let high = -Infinity, low = Infinity
    for (const row of main.dataSubset) {
        if (!(row[3] <= row[4] && row[4] <= row[2])) return
        high = Math.max(high, row[2])
        low = Math.min(low, row[3])
    }
    const transform = meta.yTransforms?.[0]?.A
    if (transform && !transform.auto && transform.range) {
        ;[high, low] = transform.range
    } else {
        if (!fitsScale(pane, main, high, low)) return
        const padding = (high - low) * props.config.EXPAND
        high += padding
        low -= padding
    }
    const { width, height } = grid
    const A = -height / (high - low)
    const pxStep = width / ((props.range[1] - props.range[0]) / props.interval)
    if (!Number.isFinite(A) || !Number.isFinite(pxStep) || pxStep <= 0) return
    const scale = { ...grid, A, B: -high * A, pxStep }
    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(width * dpr)
    canvas.height = Math.floor(height * dpr)
    canvas.style.cssText = `width:${width}px;height:${height}px;margin-left:${grid.sbMax[0]}px`
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(dpr, dpr)
    const core = { data: main.data, dataSubset: main.dataSubset, view: main.dataView,
        props, layout: layoutFn(scale, props.range, main) as typeof grid }
    const p = main.props
    const colors = props.colors
    const bars = layoutCnv(core, true, p.showVolume !== false)
    drawPriceBars(ctx, bars.dwWicks, p.colorWickDw ?? colors.wickDw, true)
    drawPriceBars(ctx, bars.upWicks, p.colorWickUp ?? colors.wickUp, true)
    drawPriceBars(ctx, bars.dwBodies, p.colorBodyDw ?? colors.candleDw, false)
    drawPriceBars(ctx, bars.upBodies, p.colorBodyUp ?? colors.candleUp, false)
    drawVolumeBars(ctx, bars.dwVolbars, p.colorVolDw ?? colors.volDw, height)
    drawVolumeBars(ctx, bars.upVolbars, p.colorVolUp ?? colors.volUp, height)
    if (p.showVolume !== false && p.showAvgVolume !== false && main.data[0].length > 5) {
        avgVolume(ctx, core, { avgVolumeSMA: 20, colorAvgVol: '#1cccb777', ...p }, bars)
    }
    if (prepend) {
        for (const line of pane.overlays) {
            if (!line.prod || line.settings.display === false) continue
            const xy = layoutFn({ ...scale }, props.range, line)
            ctx.strokeStyle = line.props.color
            ctx.lineWidth = line.props.lineWidth
            ctx.beginPath()
            for (let i = line.dataView.i1; i <= line.dataView.i2; i++) {
                const row = line.data[i]
                ctx.lineTo(xy.ti2x(row[0], i), xy.value2y(row[1]))
            }
            ctx.stroke()
        }
    }

    const host = document.createElement('div')
    host.className = prepend ? 'nvjs-preview-prepend' : 'nvjs-preview'
    host.setAttribute('aria-hidden', 'true')
    host.style.cssText = `position:absolute;inset:0;pointer-events:none;background:${colors.back};height:${prepend ? height : props.height}px`
    const shadow = host.attachShadow({ mode: 'closed' })
    shadow.append(canvas)
    if (!prepend) {
        for (const pane of layout.grids) {
            const edge = document.createElement('div')
            edge.style.cssText = `position:absolute;top:${pane.offset + pane.height}px;width:100%;height:1px;background:${colors.scale}`
            shadow.append(edge)
        }
    }
    root.prepend(host)
    return () => {
        host.remove()
        canvas.width = canvas.height = 0
    }
}
