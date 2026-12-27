<script>
    // Main component combining all grids, scales, etc.
    // Also, main event router, root of 'update' events

    import { onMount, onDestroy, untrack } from 'svelte'
    import { cancelChart, scheduleChart } from '../core/chartFrame'
    import { onFullUpload } from '../core/se/seClient'
    import Cursor from '../core/cursor'
    import DataHub from '../core/dataHub'
    import MetaHub from '../core/metaHub'
    import Scan from '../core/dataScanner'
    import Events from '../core/events'
    import Utils from '../stuff/utils'
    import Layout from '../core/layout'
    import Context from '../stuff/context'
    import Pane from './Pane.svelte'
    import Botbar from './Botbar.svelte'
    import NoDataStub from './NoDataStub.svelte'
    import IndicatorSettings from './IndicatorSettings.svelte'

    let { props = {} } = $props()
    let chartId = untrack(() => props.id)
    let initialProps = untrack(() => props)

    // Getters
    export function getLayout() {
        return layout
    }
    export function getRange() {
        return range
    }
    export function getCursor() {
        return cursor
    }
    export async function whenReady() {
        await initialization
    }

    // Setters
    export function setRange(val) {
        let emit = !(val.preventDefault ?? true)
        delete val.preventDefault
        Object.assign(range, val) // keeping the same ref
        onRangeChanged(range, emit)
    }

    export function setCursor(val) {
        let emit = !(val.preventDefault ?? true)
        delete val.preventDefault
        Object.assign(cursor, val)
        onCursorChanged(cursor, emit)
    }

    // Singleton instances
    let hub = DataHub.instance(chartId)
    let meta = MetaHub.instance(chartId)
    let events = Events.instance(chartId)
    let scan = Scan.instance(chartId)

    scan.init(initialProps)

    let interval = $state(scan.detectInterval())
    let timeFrame = $state(scan.getTimeframe())
    // The pointer mutates the shared range and explicitly schedules a chart update.
    // Keep coordinate lookups out of Svelte's per-element tracking.
    let range = $state.raw(initialProps.initialRange || scan.defaultRange())
    const cursor = new Cursor(meta)
    // Svelte does not track field mutations on class instances.
    let cursorRevision = $state(0)
    let storage = {} // Storage for helper variables
    let ctx = new Context(initialProps) // For measuring text
    let chartRR = $state(0)
    let renderedPaneIds = ''
    let layout = $state.raw(null)
    // Overlay and script type of the open settings window. Kept here because a
    // data refresh rebuilds the legend, and new panes rebuild everything below.
    let settingsOverlay = $state.raw(null)
    let settingsType

    const deferCandles = initialProps.config.DEFER_CANDLE_REDRAWS === true
    let lastFlush = -Infinity
    let lastDrawMs = 0
    let candleBacklog = null
    let initialization = Promise.resolve()
    let disposed = false
    let cursorHideTimer = null
    let lastCursorTimestamp = null
    let pendingUpdate = null

    scan.calcIndexOffsets()

    let chartProps = $derived.by(() => {
        void cursorRevision
        return Object.assign({ interval, timeFrame, range, ctx, cursor }, props)
    })

    // EVENT INTEFACE
    $effect(() => {
        events.on('chart:cursor-changed', onCursorChanged)
        events.on('chart:cursor-locked', onCursorLocked)
        events.on('chart:range-changed', onRangeChanged)
        events.on('chart:update-layout', update)
        events.on('chart:schedule-input', scheduleFrame)
        events.on('chart:update-crosshair', () => update({ layout: false, cursorOnly: true }, false))
        events.on('chart:full-update', fullUpdate)
        events.on('chart:open-settings', openSettings)
        return () => {
            // Clean-up event listeners on 'chart' component
            events.off('chart')
        }
    })

    onMount(() => {
        const font = ctx.font
        const restoreFont = () => { ctx.font = font }
        ctx.canvas.addEventListener('contextrestored', restoreFont)
        initialization = initialize()
        return () => ctx.canvas.removeEventListener('contextrestored', restoreFont)
    })

    onDestroy(() => {
        disposed = true
        cancelChart(flushUpdate)
        if (props.config.CANDLES_FIRST) onFullUpload.delete(hub.se)
        clearTimeout(cursorHideTimer)
        clearTimeout(storage.__afterAllId__)
        cursorHideTimer = null
    })

    async function initialize() {
        hub.calcSubset(range)
        hub.detectMain()
        hub.legendCollapsed = !!props.config.LEGEND_COLLAPSED

        if (!hub.chart) {
            const panes = hub.data?.panes
            console.warn(
                '[Chart] No main chart detected. id=%s panes=%s overlays=%s',
                props.id,
                panes?.length ?? 0,
                panes?.map(p => p?.overlays?.length ?? 0)
            )
        }

        // MetaHub must be inited before Layout (Layout reads meta.preSamplers etc.)
        meta.init(props)
        meta.restore()

        // Set layout immediately so chart shows even if loadScripts hangs/fails
        scan.updatePanesHash()
        layout = new Layout(chartProps, hub, meta)
        if (layout.main) {
            refreshSelection(false)
            update({ layout: false }, false)
        }

        try {
            if (props.scriptsReady) await props.scriptsReady
            if (disposed) return
            await hub.loadScripts(true)
            if (disposed) return
            scan.updatePanesHash()
            layout = new Layout(chartProps, hub, meta)
            if (layout.main) {
                refreshSelection(true)
                update({ layout: false }, false)
            }
        } catch (e) {
            if (disposed) return
            console.warn('Chart loadScripts failed, showing chart without scripts:', e)
        }
    }

    // Keep the legend on the last visible candle while the pointer is away.
    function selectLatestRow() {
        const main = hub.mainOv
        if (layout.indexBased) {
            const last = (main.indexOffset ?? 0) + main.data.length - 1
            cursor.ti = Math.min(last, Math.floor(range[1]))
        } else {
            cursor.ti = Utils.nearestTs(range[1], main.dataSubset, range)[1]?.[0]
        }
        if (!Number.isFinite(cursor.ti) || cursor.ti < range[0]) {
            cursor.clearSelection()
            return
        }
        cursor.xValues(hub, layout, chartProps)
    }

    function onCursorChanged($cursor, emit = true) {
        if (disposed) return
        // Emit a global event (hook)
        if ($cursor.mode) cursor.mode = $cursor.mode
        if (cursor.mode !== 'explore' && layout?.main) {
            cursor.xSync(hub, layout, chartProps, $cursor)
            if ($cursor.visible === false) {
                // One more update to hide the cursor
                clearTimeout(cursorHideTimer)
                cursorHideTimer = setTimeout(() => {
                    cursorHideTimer = null
                    update({ layout: false, cursorOnly: true })
                })
            }
        }
        updateCursorEvent($cursor, emit)
        update({ layout: false, cursorOnly: true }, emit)
    }

    function updateCursorEvent($cursor, emit, changedOnly = false) {
        const timestamp = getCursorTimestamp()
        if (changedOnly && timestamp === lastCursorTimestamp) return
        lastCursorTimestamp = timestamp
        if (emit) events.emit('$cursor-update', Utils.makeCursorEvent($cursor, cursor, layout, timestamp))
    }

    function getCursorTimestamp() {
        const grid = layout?.main
        const main = hub.mainOv
        const data = main?.data
        const x = cursor.pointerX
        if (!grid || !data?.length || cursor.visible === false || cursor.mode === 'explore' || !Number.isFinite(x)) {
            return null
        }
        // Test the pointer before snapping. Candle centers and mouse events can round to adjacent pixels.
        if (!layout.indexBased) {
            const first = Math.floor(grid.time2x(data[0][0]))
            const last = Math.ceil(grid.time2x(data.at(-1)[0]))
            if (x < first - 1 || x > last + 1) return null
        }

        const time = cursor.getValue(hub.chart.id, main.id)?.[0]
        return Number.isFinite(time) ? time : null
    }

    function onCursorLocked(state) {
        if (cursor.scrollLock && state) return
        cursor.locked = state
    }

    // TODO: init cursor when trackpad scrolling
    // is the first input (no mousemove yet)
    function onRangeChanged($range, emit = true) {
        if (disposed) return
        // Emit a global event (hook)
        if (emit) events.emit('$range-update', $range)
        rangeUpdate($range)
        hub.updateRange(range)
        update({ rangeChanged: true }, emit)
    }

    function refreshSelection(emit, delay = 0) {
        if (cursor.mode === 'explore') return
        if (!layout?.main || !hub.mainOv?.data?.length) {
            cursor.clearSelection()
        } else if (cursor.pointerX === undefined) {
            selectLatestRow()
        } else {
            cursor.refresh(hub, layout, chartProps, !delay)
            if (!cursor.locked && delay) Utils.afterAll(storage, () => {
                if (disposed || cursor.locked) return
                refreshSelection(emit)
                update({ layout: false, cursorOnly: true }, emit)
            }, delay)
        }
        const { x, y, gridId, mode, visible } = cursor
        updateCursorEvent({ x, y, gridId, mode, visible }, emit, true)
    }

    // A new layout can put another price under a resting crosshair.
    function updateCursorPrices() {
        const grid = layout.grids?.[cursor.gridId]
        // A collapsed pane has no axis to read.
        if (!cursor.scales || !(grid?.height > 0)) return
        const prices = {}
        for (const scale of Object.values(grid.scales)) {
            const id = scale.scaleSpecs.id
            const price = cursor.y2value(cursor.y, scale)
            prices[id] = Number.isFinite(price) ? price : cursor.scales[id]
        }
        cursor.scales = prices
    }

    function update(opt = {}, emit = true) {
        if (disposed) return
        if (!opt || typeof opt !== 'object') opt = {}
        // Every request in the frame must belong to the same candle burst.
        if (deferCandles) {
            if (!pendingUpdate) candleBacklog = opt.candleBacklog
            if (opt.immediate || candleBacklog !== opt.candleBacklog) candleBacklog = null
        }
        pendingUpdate ??= {}
        let needsLayout = opt.layout !== false || opt.updateHash
        pendingUpdate.layout = pendingUpdate.layout || needsLayout
        pendingUpdate.emit = pendingUpdate.emit || emit
        pendingUpdate.updateHash = pendingUpdate.updateHash || !!opt.updateHash
        pendingUpdate.content = pendingUpdate.content || opt.cursorOnly !== true
        // A data refresh in the same frame must respect a silent range setter.
        if (opt.rangeChanged) pendingUpdate.refreshCursor = { emit, delay: props.config.QUANTIZE_AFTER }
        if (opt.refreshCursor) pendingUpdate.refreshCursor ??= { emit }

        if (opt.immediate) {
            cancelChart(flushUpdate, true)
            flushUpdate()
            return
        }
        scheduleFrame()
    }

    function scheduleFrame(input) {
        if (!disposed) scheduleChart(flushUpdate, input)
    }

    function flushUpdate() {
        if (disposed || !pendingUpdate) return
        if (!deferCandles) return drawUpdate()
        const now = performance.now()
        // A slow worker alone shouldn't throttle cheap draws. Auto precision
        // needs every layout sample, even during a backlog.
        const interval = Math.min(120, 4 * lastDrawMs)
        if (candleBacklog?.candlesOnly && candleBacklog.pending > 1 &&
            now - lastFlush < interval && hub.allOverlays().every(ov => ov.settings?.precision !== undefined)) {
            scheduleFrame()
            return
        }
        lastFlush = now
        candleBacklog = null
        drawUpdate()
        lastDrawMs = performance.now() - now
    }

    function drawUpdate() {
        let { layout: needsLayout, emit, updateHash, content, refreshCursor } = pendingUpdate
        pendingUpdate = null

        // Emit a global event (hook)
        if (emit) events.emit('$chart-pre-update')
        cursorRevision++
        // If we changed UUIDs of but don't want to trigger
        // the full update, we need to set updateHash:true
        if (updateHash) scan.updatePanesHash()

        if (needsLayout) {
            if (settingsOverlay) refreshSettings()
            remountPanes()
            // When only panes/overlays changed (e.g. script-produced overlays),
            // update layout and remake grid without re-running fullUpdate (loadScripts).
            const remake = scan.panesChanged()
            if (remake) {
                scan.updatePanesHash()
                updatePointers()
            }
            layout = new Layout(chartProps, hub, meta)
            const prices = cursor.scales
            if (refreshCursor) refreshSelection(refreshCursor.emit, refreshCursor.delay)
            // A selection refresh usually recalculates the prices too.
            if (cursor.scales === prices) updateCursorPrices()
            events.emit('update-pane', layout) // Update all panes
            events.emitSpec('botbar', 'update-bb', layout)
            if (remake) events.emit('remake-grid')
            if (emit) events.emit('$chart-update')
            return
        }

        if (!layout) return
        events.emit(content ? 'update-pane' : 'update-cursor-pane', layout)
        events.emitSpec('botbar', 'update-bb', layout)
        if (emit) events.emit('$chart-update')
    }

    // Follow the indicator to its new overlay, or close the window without it.
    // During a recalculation the script can exist without an overlay.
    function refreshSettings() {
        const { prod } = settingsOverlay
        const script = findScript(prod)
        const current = hub.allOverlays().find(ov => ov.prod === prod)
        if (script?.type !== settingsType || (!script && !current)) settingsOverlay = null
        else if (current) settingsOverlay = current
    }

    function openSettings(overlay) {
        settingsOverlay = overlay
        settingsType = findScript(overlay.prod)?.type
    }

    function findScript(uuid) {
        return hub.panes().flatMap(pane => pane.scripts || []).find(s => s.uuid === uuid)
    }

    // Refresh overlay instances and layout while preserving indicator history.
    export function refreshPresentation(opt = {}) {
        if (disposed) return
        if (opt.resetRange) {
            rangeUpdate(scan.defaultRange())
            hub.updateRange(range)
        }
        updatePointers()
        // Overlay constructors can capture props and register metadata.
        meta.init(props)
        meta.restore()
        update({ immediate: true, refreshCursor: opt.resetRange })
        events.emit('remake-grid')
        events.emit('update-legend')
    }

    // Pane components own positional event subscriptions and grid resources.
    function paneIds() {
        return JSON.stringify([hub.mainPaneId, hub.panes().map(pane => pane.uuid)])
    }

    function remountPanes() {
        const ids = paneIds()
        if (ids === renderedPaneIds) return false
        renderedPaneIds = ids
        chartRR++
        return true
    }

    function drawSeries() {
        scan.updatePanesHash()
        // The final update still owns the public cursor notification.
        const timestamp = lastCursorTimestamp
        if (remountPanes()) {
            // Paint new canvases on mount. The old panes are about to be destroyed.
            layout = new Layout(chartProps, hub, meta)
            for (const grid of layout.grids) grid.drawOnMount = true
            refreshSelection(false)
        } else {
            update({ immediate: true, refreshCursor: true }, false)
            events.emit('update-legend')
        }
        lastCursorTimestamp = timestamp
    }

    function sharesCandles(previous, next) {
        if (!previous.length || !next.length) return false
        const matches = (row, other) => row.every((value, i) => value === other?.[i])
        if (matches(previous[0], next[0])) return true

        // Sample inside the overlap to avoid a changing live candle at the edge.
        // A single identical row is enough to prefer the normal draw schedule.
        const [start, end] = Utils.fastFilter2(previous, next[0][0], next.at(-1)[0])
        if (start >= end) return false
        for (const fraction of [0.25, 0.5, 0.75]) {
            const row = previous[start + Math.floor((end - start) * fraction)]
            if (matches(row, Utils.nearestTs(row[0], next)[1])) return true
        }
        return false
    }

    // Full update when the dataset or list of panes/overlays changes.
    // TODO: update only panes with overlay changes.
    export async function fullUpdate(opt = {}) {
        if (disposed) return
        // Its fields must not reach an indicator of another type
        if (settingsOverlay) refreshSettings()
        const series = props.config.CANDLES_FIRST === true && !hub.se.chart.scripts.length && opt.series
        const replace = series === 'replace'
        const previous = scan.main
        const previousFrame = timeFrame
        const source = hub.data
        const previousMain = hub.mainOv
        let prevIbMode = scan.ibMode
        interval = scan.detectInterval()
        timeFrame = scan.getTimeframe()
        let ibc = scan.ibMode !== prevIbMode
        if (!range.length || opt.resetRange || ibc) {
            rangeUpdate(scan.defaultRange())
        }
        let shift
        // History prepends shift bar indices while keeping the same candles visible.
        if (opt.range) {
            shift = opt.range[0] - range[0]
            rangeUpdate(opt.range)
        }
        updatePointers(shift)
        scan.calcIndexOffsets()
        hub.calcSubset(range)
        hub.init(hub.data)
        hub.detectMain()
        const reuse = previousMain && previousMain === hub.mainOv
        // Polling clients often resend a copy with only the tail changed.
        const refresh = replace && previousFrame === timeFrame && !ibc &&
            sharesCandles(previous, scan.main)
        const preview = series && !refresh && hub.panes().some(pane => pane.scripts?.length) &&
            scan.main.length > 10000 &&
            scan.main.length > 10 * hub.mainOv.dataSubset.length &&
            (reuse || paneIds() !== renderedPaneIds)
        function resetMeta() {
            meta.init(props)
            meta.restore()
        }
        let cleared = false, painted = false
        function prepareSeries() {
            if (replace) {
                if (cursor.mode === 'explore') cursor.clearSelection()
                for (const ov of hub.allOverlays()) if (ov.prod) ov.data = []
                hub.updateRange(range)
                cleared = true
            }
            function paint() {
                if (disposed || source !== hub.data) return
                drawSeries()
                painted = true
            }
            return { replace, paint }
        }
        if (preview) onFullUpload.set(hub.se, prepareSeries)
        else if (props.config.CANDLES_FIRST) onFullUpload.delete(hub.se)
        if (preview && reuse) meta.calcOhlcMap()
        else resetMeta()
        try {
            await hub.loadScripts(true, opt.edit)
        } catch (error) {
            if (disposed) return
            if (preview && source !== hub.data) throw error
            if (preview && reuse) resetMeta()
            if (cleared && !painted) update({ immediate: true, refreshCursor: true }, false)
            events.emit('remake-grid')
            throw error
        } finally {
            if (preview && onFullUpload.get(hub.se) === prepareSeries) onFullUpload.delete(hub.se)
        }
        if (disposed || (preview && source !== hub.data)) return
        if (preview && reuse) resetMeta()
        scan.updatePanesHash()
        updatePointers()
        update({ immediate: true, refreshCursor: true })
        events.emit('remake-grid')
    }

    // Instant range update
    function rangeUpdate($range) {
        range = $range
        chartProps.range = range // Instant update
    }

    // Pointers hold the range array and may be in the middle of a drag.
    // Call this before the first layout of a refresh.
    function updatePointers(shift) {
        events.emit('update-view', { range, interval, timeFrame, shift })
    }
</script>

{#key chartRR}
    <!-- Full chart re-render -->
    <div class="nvjs-chart">
        {#if layout && layout.main}
            {#each hub.panes() as pane, i}
                <Pane
                    id={i}
                    layout={layout.grids[i]}
                    props={chartProps}
                    main={pane === hub.chart}
                />
            {/each}
            <Botbar props={chartProps} {layout} />
        {:else}
            <NoDataStub {props} />
        {/if}
    </div>
{/key}
{#if settingsOverlay}
    {#key settingsOverlay.prod}
        <IndicatorSettings
            props={chartProps}
            overlay={settingsOverlay}
            onClose={() => (settingsOverlay = null)}
        />
    {/key}
{/if}

<style>
</style>
