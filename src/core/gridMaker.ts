import Const from '../stuff/constants'
import Utils, { lowerBound } from '../stuff/utils'

import layoutFn from './layoutFn'
import Scale from './gridScale'

const { TIMESCALES, WEEK, MONTH, YEAR, HOUR, DAY } = Const

/* Scales System:

    scaleTemplate: [['C'], ['A','B']] // Scales displayed
    scaleSideIdxs: ['C','A'] // Selected scales for each side
    scaleIndex: 'A' // Main scale (applied to the grid)

    Each overlay can be attached to a scale:

    overlay.settings = {
        scale: 'A' // By default, or
        scale: 'X' // 'custom' scale
    }

    // TODO: implement
    pane.settings = {
        linkScales: {
            scales: ['A', 'X'],
            type: 'percent'
        }
    }

*/

interface Overlay {
    id: number
    settings: {
        scale?: string
        display?: boolean
    }
    dataSubset?: any[]
    main?: boolean
}

interface Pane {
    overlays: Overlay[]
}

interface Hub {
    panes: () => Pane[]
    mainOv: {
        dataSubset: any[]
        dataView: {
            src: any[]
            i1: number
            i2: number
        }
    }
    indexBased: boolean
}

interface Meta {
    ohlc: (t: number) => [number, number, number, number] | undefined
}

interface Settings {
    logScale?: boolean
    scaleIndex?: string
    scaleTemplate?: [string[], string[]]
    scaleSideIdxs?: string[]
    height?: number
    scales?: Record<string, { log?: boolean; precision?: number }>
}

interface Props {
    interval: number
    timeFrame: number
    range: [number, number]
    timezone: number
    width: number
    config: {
        GRIDX: number
    }
}

interface Specs {
    hub: Hub
    meta: Meta
    props: Props
    settings: Settings
    height: number
}

interface ScaleSrc {
    id: string
    gridId: number
    ovs: Overlay[]
    ovIdxs: number[]
    log: boolean
    precision?: number
}

interface LayoutSelf {
    indexBased: boolean
    spacex: number
    pxStep: number
    startx: number
    tStep: number
    xs: [number, number, number, number][]
    width: number
    height: number
    scales: Record<string, any>
    scaleIndex: string
    sb: [number, number]
    sbMax: [number, number]
    settings: Settings
    main: boolean
    id: number
    mainGrid?: LayoutSelf
    ys: [number, number][]
    ohlc: (t: number) => [number, number, number, number] | undefined
    A: number
    B: number
    scaleSpecs: any
}

interface GridMakerResult {
    create: () => LayoutSelf
    getLayout: () => LayoutSelf
    setMaxSidebar: (v: [number, number]) => void
    getSidebar: () => [number, number]
    id: () => number
}

// mainGrid - ref to the main grid
function GridMaker(id: number, specs: Specs, mainGrid: LayoutSelf | null = null): GridMakerResult {
    let { hub, meta, props, settings, height } = specs
    let { interval, timeFrame, range, timezone } = props

    // let y_t = null // TODO: implement
    let ls = !!settings.logScale // Pane's log scale

    // All overlays
    let ovs = hub.panes()[id].overlays

    // Main data
    let data = hub.mainOv.dataSubset
    let view = hub.mainOv.dataView

    // Layout object
    let self: Partial<LayoutSelf> = { indexBased: hub.indexBased }

    // Split overlays by scale (default scale: 'A')
    function scaleSplit(): ScaleSrc[] {
        let scales = unpackScales()
        for (var i = 0; i < ovs.length; i++) {
            let ov = ovs[i]
            let id = ov.settings.scale || 'A'
            if (!scales[id]) {
                scales[id] = defineNewScale(id)
            }
            scales[id].ovs.push(ov)
            scales[id].ovIdxs.push(i)
        }
        return Object.values(scales)
    }

    // Unpack scales defined in pane.settings.scale
    function unpackScales(): Record<string, ScaleSrc> {
        let out: Record<string, ScaleSrc> = {
            A: defineNewScale('A')
        }
        for (var scaleId in settings.scales || {}) {
            let proto = settings.scales![scaleId]
            out[scaleId] = defineNewScale(scaleId, proto)
        }
        return out
    }

    function defineNewScale(
        scaleId: string,
        proto: { log?: boolean; precision?: number } = {}
    ): ScaleSrc {
        return {
            id: scaleId,
            gridId: id,
            ovs: [],
            ovIdxs: [],
            log: proto.log ?? ls,
            precision: proto.precision
        }
    }

    function calcPositions(): void {
        let dt = range[1] - range[0]

        // A pixel space available to draw on (x-axis)
        self.spacex = props.width - self.sbMax![0] - self.sbMax![1]

        // Candle capacity
        let capacity = dt / interval
        self.pxStep = self.spacex / capacity

        // px / time ratio
        let r = self.spacex / dt

        // Fix for index-based mode: use view index instead of timestamp
        if (self.indexBased) {
            self.startx = (view.i1 - range[0]) * r
        } else {
            self.startx = ((data[0]?.[0] ?? range[0]) - range[0]) * r
        }
    }

    // Select nearest good-loking t step (m is target scale)
    function timeStep(): number {
        let k = self.indexBased ? timeFrame : 1
        let xrange = (range[1] - range[0]) * k
        let m = xrange * (props.config.GRIDX / props.width)
        let s = TIMESCALES as number[]
        return Utils.nearestA(m, s)[1]!
    }

    function gridX(): void {
        // If this is a subgrid, no need to calc a timeline,
        // we just borrow it from the mainGrid
        if (!mainGrid) {
            calcPositions()

            self.tStep = timeStep()
            self.xs = []
            if (!data.length) return
            const dt = range[1] - range[0]
            const r = self.spacex! / dt

            // Real dt determened by the data

            let realDt = Utils.realTimeRange(data)
            if (!self.indexBased) realDt = dt

            // Fix calculation of fixOffset in the index-based mode,
            // when showing dataSubset partially
            if (self.indexBased && range[1] - view.src.length > 0) {
                let k = 1 - (range[1] - view.src.length) / dt
                realDt /= k
            }
            // We should start outside of the screen to make marks
            // presistent. Good starting points: start of a month,
            // and start of a year
            let i0 = view.i1
            if (realDt > 10 * DAY) {
                const start = new Date(view.src[i0][0])
                if (realDt > 10 * MONTH) start.setUTCMonth(0, 1)
                else start.setUTCDate(1)
                // Include the preceding bar so the boundary has its usual rank.
                i0 = Math.max(0, lowerBound(view.src, start.setUTCHours(0, 0, 0, 0)) - 1)
            }
            addTimeLines(i0, r)

            // TODO: fix grid extension for bigger timeframes
            if (!self.indexBased && timeFrame < WEEK && r > 0) {
                extendLeft(dt, r)
                extendRight(dt, r)
            } else if (self.indexBased && r > 0) {
                extendLeft(dt, r)
                extendRight(dt, r)
            }
        } else {
            self.tStep = mainGrid.tStep
            self.pxStep = mainGrid.pxStep
            self.startx = mainGrid.startx
            self.spacex = mainGrid.spacex
            self.xs = mainGrid.xs
        }
    }

    function addTimeLines(first: number, r: number): void {
        const lines = self.xs!
        const step = self.tStep!
        const stride = Math.max(1, Math.round(step / timeFrame))
        const shift = timeFrame < DAY ? timezone * HOUR : 0
        const left = range[0]
        for (let i = first; i <= view.i2; i++) {
            const time = view.src[i][0]
            const previous = view.src[i - 1]?.[0]
            const t = time + shift
            const prev = previous + shift
            let rank = timeFrame
            let priority = 1
            // Month and year can change only across a day boundary. Most intraday
            // bars need neither a Date object nor a screen coordinate.
            const newDay = Math.floor(t / DAY) !== Math.floor(prev / DAY)
            if (newDay && (previous || timeFrame === YEAR) && Utils.getYear(t) !== Utils.getYear(prev)) {
                rank = YEAR
            } else if (newDay && previous && Utils.getMonth(t) !== Utils.getMonth(prev)) {
                rank = MONTH
            } else if (t % DAY === 0) {
                rank = DAY
                priority = Utils.getDay(t) === 13 ? 0 : 0.9
            } else if (self.indexBased ? i % stride !== 0 : t % step !== 0) {
                continue
            }

            const last = lines[lines.length - 1]
            if (t - (last?.[1] ?? 0) < step * 0.8) {
                if (!last || rank * priority <= last[2] * last[3]) continue
                lines.pop()
            }
            const x = Math.floor(((self.indexBased ? i : time) - left) * r)
            lines.push([x, t, rank, priority])
        }
    }

    function extendLeft(dt: number, r: number): void {
        if (!self.xs!.length || !isFinite(r)) return

        let t = self.xs![0][1]
        let i = view.i1
        while (true) {
            if (self.indexBased) {
                let step = Math.max(1, Math.round(self.tStep! / timeFrame))
                i -= step
                let x = Math.floor((i - range[0]) * r)
                if (x < 0) break
                let p = view.src[i]
                if (!p) break
                self.xs!.unshift([x, p[0], timeFrame, 1])
            } else {
                t -= self.tStep!
                let x = Math.floor((t - range[0]) * r)
                if (x < 0) break
                // TODO: ==========> And insert it here somehow
                if (t % timeFrame === 0) {
                    self.xs!.unshift([x, t, timeFrame, 1])
                }
            }
        }
    }

    function extendRight(dt: number, r: number): void {
        if (!self.xs!.length || !isFinite(r)) return

        let t = self.xs![self.xs!.length - 1][1]
        let i = view.i2
        while (true) {
            if (self.indexBased) {
                let step = Math.max(1, Math.round(self.tStep! / timeFrame))
                i += step
                let x = Math.floor((i - range[0]) * r)
                if (x > self.spacex!) break
                let p = view.src[i]
                if (!p) break
                self.xs!.push([x, p[0], timeFrame, 1])
            } else {
                t += self.tStep!
                let x = Math.floor((t - range[0]) * r)
                if (x > self.spacex!) break
                if (t % interval === 0) {
                    self.xs!.push([x, t, interval, 1])
                }
            }
        }
    }

    function applySizes(): void {
        self.width = props.width - self.sbMax![0] - self.sbMax![1]
        self.height = height
    }

    function makeScales(): void {
        let scales: Record<string, any> = {}
        for (var src of scaleSplit()) {
            let scale = new (Scale as any)(src.id, src, specs)
            scales[src.id] = scale
        }
        self.scales = scales
    }

    // Select left and right sidebars, set the main scale
    function selectSidebars(): void {
        if (!self.scales![settings.scaleIndex!]) {
            settings.scaleIndex = 'A'
        }
        self.scaleIndex = settings.scaleIndex

        // Scale sides config
        if (!settings.scaleTemplate) {
            settings.scaleTemplate = [[], Object.keys(self.scales!)]
        }
        let sides = settings.scaleTemplate
        if (!sides[0] || !sides[1]) {
            console.error('Define scaleTemplate as [[],[]]')
        }

        // Left and right indices
        if (!settings.scaleSideIdxs) {
            settings.scaleSideIdxs = []
        }
        // Auto-detect initial idxs
        let idxs = settings.scaleSideIdxs
        Utils.autoScaleSideId(0, sides as any, idxs as any)
        Utils.autoScaleSideId(1, sides as any, idxs as any)

        // Sidebars' widths
        self.sb = [0, 0]

        // Left sidebar id
        let lid = sides[0].includes(idxs[0]) ? idxs[0] : null
        self.sb[0] = self.scales![lid!] ? self.scales![lid!].sb : 0

        // Right sidebar id
        let rid = sides[1].includes(idxs[1]) ? idxs[1] : null
        self.sb[1] = self.scales![rid!] ? self.scales![rid!].sb : 0
    }

    // Merge current selected scale with x-axis variables
    function mergeScale(): void {
        let sb = self.sb // save scale pair
        Object.assign(self, self.scales![self.scaleIndex!])
        self.sb = sb

        // If there are no overlays/scales
        self.ys = self.ys || []
    }

    makeScales()
    selectSidebars()

    return {
        // First we need to calculate max sidebar width
        // (among all grids). Then we can actually make
        // them
        create: (): LayoutSelf => {
            gridX()
            applySizes()

            // Link to the master grid (candlesticks)
            if (mainGrid) {
                self.mainGrid = mainGrid
            }

            self.settings = settings // Grid params
            self.main = !mainGrid // Main grid or not
            self.id = id // Grid Id

            mergeScale() // Merge selected scale

            // Here we add some helpful functions for
            // plugin creators
            self.ohlc = meta.ohlc.bind(meta)
            return layoutFn(self as unknown as any, range) as unknown as LayoutSelf
        },
        getLayout: (): LayoutSelf => self as unknown as LayoutSelf,
        setMaxSidebar: (v: [number, number]): void => {
            self.sbMax = v
        },
        getSidebar: (): [number, number] => self.sb!,
        id: (): number => id
    }
}

export default GridMaker
