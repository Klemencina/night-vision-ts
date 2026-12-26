<script>
    // Main component combining all grids, scales, etc.
    // Also, main event router, root of 'update' events

    import { onMount, onDestroy, untrack } from 'svelte'
    import { onExecution } from '../core/se/seClient'
    import { previewSeries } from '../core/seriesPreview'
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

    let preview = null
    function dismissPreview() {
        if (!preview) return
        cancelAnimationFrame(preview.frame)
        preview.remove?.()
        preview = null
    }

    function preparePreview(mode) {
        // On small histories a second draw can cost more than waiting for the worker.
        if (hub.mainOv.data.length < 20000 || !hub.panes().some(pane => pane.scripts?.length)) return
        const current = preview = {}
        const worker = hub.se.ww?.worker
        const dpr = window.devicePixelRatio
        const { width, height } = props
        const rows = hub.mainOv.data
        const last = rows.at(-1)
        const close = last?.[4]
        function watch() {
            if (current !== preview) return
            if (worker !== hub.se.ww?.worker || dpr !== window.devicePixelRatio ||
                width !== props.width || height !== props.height || rows !== hub.mainOv?.data ||
                last !== rows.at(-1) || close !== last?.[4]) return dismissPreview()
            if (current.remaining && --current.remaining === 0) return dismissPreview()
            current.frame = requestAnimationFrame(watch)
        }
        onExecution.set(hub.se, () => {
            if (current !== preview) return
            try {
                current.remove = previewSeries(hub, meta, chartProps, layout, mode === 'prepend')
                if (current.remove) watch()
            } catch {
                // A failed preview must never reject a worker command.
                dismissPreview()
            }
        })
        return current
    }

    let updateRaf = null
    let initialization = Promise.resolve()
    let disposed = false
    let cursorHideTimer = null
    let lastCursorTimestamp = null
    let pendingUpdate = {
        layout: false,
        emit: false,
        updateHash: false,
        content: false,
        refreshCursor: null
    }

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
        events.on('chart:update-crosshair', () => update({ layout: false, cursorOnly: true }, false))
        events.on('chart:full-update', fullUpdate)
        return () => {
            // Clean-up event listeners on 'chart' component
            events.off('chart')
        }
    })

    onMount(() => {
        initialization = initialize()
    })

    onDestroy(() => {
        disposed = true
        dismissPreview()
        if (updateRaf !== null) cancelAnimationFrame(updateRaf)
        updateRaf = null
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

    function update(opt = {}, emit = true) {
        if (disposed) return
        if (!opt || typeof opt !== 'object') opt = {}
        let needsLayout = opt.layout !== false || opt.updateHash
        pendingUpdate.layout = pendingUpdate.layout || needsLayout
        pendingUpdate.emit = pendingUpdate.emit || emit
        pendingUpdate.updateHash = pendingUpdate.updateHash || !!opt.updateHash
        pendingUpdate.content = pendingUpdate.content || opt.cursorOnly !== true
        // A data refresh in the same frame must respect a silent range setter.
        if (opt.rangeChanged) pendingUpdate.refreshCursor = { emit, delay: props.config.QUANTIZE_AFTER }
        if (opt.refreshCursor) pendingUpdate.refreshCursor ??= { emit }

        if (opt.immediate) {
            if (updateRaf != null) {
                cancelAnimationFrame(updateRaf)
                updateRaf = null
            }
            flushUpdate()
            return
        }

        if (updateRaf == null) {
            updateRaf = requestAnimationFrame(flushUpdate)
        }
    }

    function flushUpdate() {
        updateRaf = null
        if (disposed) return
        let { layout: needsLayout, emit, updateHash, content, refreshCursor } = pendingUpdate
        pendingUpdate = { layout: false, emit: false, updateHash: false, content: false, refreshCursor: null }

        // Emit a global event (hook)
        if (emit) events.emit('$chart-pre-update')
        cursorRevision++
        // If we changed UUIDs of but don't want to trigger
        // the full update, we need to set updateHash:true
        if (updateHash) scan.updatePanesHash()

        if (needsLayout) {
            // Pane components own positional event subscriptions and grid resources.
            // Recreate them when panes change or a different pane becomes main.
            const paneIds = JSON.stringify([hub.mainPaneId, hub.panes().map(pane => pane.uuid)])
            if (paneIds !== renderedPaneIds) {
                renderedPaneIds = paneIds
                chartRR++
            } else {
                // A keyed remount needs its next layout pass to paint the new canvases.
                dismissPreview()
            }
            // When only panes/overlays changed (e.g. script-produced overlays),
            // update layout and remake grid without re-running fullUpdate (loadScripts).
            const remake = scan.panesChanged()
            if (remake) scan.updatePanesHash()
            layout = new Layout(chartProps, hub, meta)
            if (refreshCursor) refreshSelection(refreshCursor.emit, refreshCursor.delay)
            events.emit('update-pane', layout) // Update all panes
            events.emitSpec('botbar', 'update-bb', layout)
            if (remake) events.emit('remake-grid')
            if (emit) events.emit('$chart-update')
            return
        }

        if (!layout) return
        dismissPreview()
        events.emit(content ? 'update-pane' : 'update-cursor-pane', layout)
        events.emitSpec('botbar', 'update-bb', layout)
        if (emit) events.emit('$chart-update')
    }

    // Refresh overlay instances and layout while preserving indicator history.
    export function refreshPresentation(opt = {}) {
        if (disposed) return
        if (opt.resetRange) {
            rangeUpdate(scan.defaultRange())
            hub.updateRange(range)
        }
        // Overlay constructors can capture props and register metadata.
        meta.init(props)
        meta.restore()
        update({ immediate: true, refreshCursor: opt.resetRange })
        events.emit('remake-grid')
        events.emit('update-legend')
    }

    // Full update when the dataset or list of panes/overlays changes.
    // TODO: update only panes with overlay changes.
    export async function fullUpdate(opt = {}) {
        if (disposed) return
        dismissPreview()
        let prevIbMode = scan.ibMode
        interval = scan.detectInterval()
        timeFrame = scan.getTimeframe()
        let ibc = scan.ibMode !== prevIbMode
        if (!range.length || opt.resetRange || ibc) {
            rangeUpdate(scan.defaultRange())
        }
        // History prepends shift bar indices while keeping the same candles visible.
        if (opt.range) rangeUpdate(opt.range)
        scan.calcIndexOffsets()
        hub.calcSubset(range)
        hub.init(hub.data)
        hub.detectMain()
        // Script results can remake grids before loadScripts resolves.
        meta.init(props)
        meta.restore()
        const current = opt.series && hub.mainOv?.data && preparePreview(opt.series)
        try {
            const loading = hub.loadScripts(true)
            onExecution.delete(hub.se)
            await loading
        } catch (error) {
            if (current === preview) dismissPreview()
            if (disposed) return
            events.emit('remake-grid')
            throw error
        }
        if (disposed) return
        // Normally flushUpdate removes the host. Limit the wait if a remounted
        // renderer never requests its first layout.
        if (current && current === preview) current.remaining = 4
        scan.updatePanesHash()
        update({ immediate: true, refreshCursor: true })
        events.emit('remake-grid')
    }

    // Instant range update
    function rangeUpdate($range) {
        range = $range
        chartProps.range = range // Instant update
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

<style>
    :global(.nvjs-preview) + .nvjs-chart,
    :global(.nvjs-preview-prepend) + .nvjs-chart :global(.nvjs-pane:first-child) {
        opacity: 0;
    }
</style>
