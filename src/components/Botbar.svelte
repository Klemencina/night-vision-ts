<script>
    // The Bottom Bar. Information flow:
    // Input: props, layout, (?events)
    // Output: canvas, (?events)

    // TODO: add support of overlays with
    // drawBotbar() function

    import { onMount, onDestroy, untrack } from 'svelte'
    import Events from '../core/events'
    import DataHub from '../core/dataHub'
    import dpr from '../stuff/dprCanvas'
    import whenAttached from '../stuff/whenAttached'
    import Utils from '../stuff/utils'
    import bb from '../core/primitives/botbar'

    let { props = {}, layout = {} } = $props()
    let chartId = untrack(() => props.id)

    let bbUpdId = `botbar`
    let bbId = $derived(`${props.id}-botbar`)
    let canvasId = $derived(`${props.id}-botbar-canvas`)

    let events = Events.instance(chartId)
    let disposed = false
    let setupFrame = null
    let waiting = null // Observer of a canvas outside the document

    let showPanel = $state(true)

    // EVENT INTERFACE
    $effect(() => {
        events.on(`${bbUpdId}:update-bb`, update)
        events.on(`${bbUpdId}:show-bb-panel`, f => (showPanel = f))
        return () => {
            events.off(`${bbUpdId}`)
        }
    })

    let bbStyle = $derived(`
    background: ${props.colors.back};
    width: ${(layout.botbar || {}).width}px;
    height: ${(layout.botbar || {}).height}px;
`)

    let element = $state(null) // Bound canvas, set up as `canvas`
    let canvas = $state(null) // Canvas ref
    let ctx = $state(null) // Canvas context
    let mc = $state(null) // Hammer manager for time-scale zoom
    let dragState = $state(null) // { x } for horizontal pan
    let rafPending = $state(null) // requestAnimationFrame id for throttled range-changed

    let width = $derived((layout.botbar || {}).width)

    // Watch for resize
    $effect(() => {
        if (width) {
            resizeWatch()
        }
    })

    onMount(() => {
        scheduleSetup()
    })
    onDestroy(() => {
        disposed = true
        waiting?.disconnect()
        if (setupFrame !== null) cancelAnimationFrame(setupFrame)
        setupFrame = null
        if (rafPending != null) cancelAnimationFrame(rafPending)
        rafPending = null
        if (mc) mc.destroy()
        mc = null
        dragState = null
    })

    function scheduleSetup() {
        if (disposed || waiting || setupFrame !== null) return
        setupFrame = requestAnimationFrame(() => {
            setupFrame = null
            if (!disposed) setup()
        })
    }

    function setup() {
        if (disposed) return
        let botbar = layout.botbar
        if (!botbar) return
        waiting = whenAttached(element, () => {
            waiting = null
            setup()
        })
        if (waiting) return
        ;[canvas, ctx] = dpr.setup(element, botbar.width, botbar.height)
        update()
        setupTimeScaleZoom().catch(error => {
            if (!disposed) console.warn('Time scale setup failed:', error)
        })
    }

    // Time-scale zoom: vertical drag on botbar (same idea as price scale on sidebar)
    async function setupTimeScaleZoom() {
        let hub = DataHub.instance(props.id)
        if (!canvas || !layout.botbar || !layout.main || !hub.mainOv) return
        const Hammer = await import('hammerjs')
        if (disposed) return
        mc = new Hammer.Manager(canvas)
        mc.add(new Hammer.Pan({ direction: Hammer.DIRECTION_HORIZONTAL, threshold: 0 }))
        mc.add(new Hammer.Tap({ event: 'doubletap', taps: 2, posThreshold: 50 }))

        mc.on('panstart', event => {
            if (!props.range?.length) return
            dragState = {
                x: event.center.x
            }
        })

        function flushRangeChange() {
            rafPending = null
            if (disposed) return
            events.emit('range-changed', props.range)
            update()
        }

        mc.on('panmove', event => {
            if (!dragState || !props.range?.length) return
            let hub = DataHub.instance(props.id)
            let data = hub.mainOv?.data
            if (!data || data.length < 2) return
            let mainLayout = layout.main
            if (!mainLayout?.ti) return
            let interval = props.interval || 1000
            let cfg = props.config || {}
            let minZoom = (cfg.MIN_ZOOM ?? 5) * (Utils.isMobile ? 0.5 : 1)
            let maxZoom = cfg.MAX_ZOOM ?? 5000
            let width = layout.botbar.width
            if (!width) return

            let dx = event.center.x - dragState.x
            dragState.x = event.center.x
            // TradingView-style: anchor on right edge (latest visible time), expand/shrink to the left
            // Inverted: drag right = zoom OUT (longer range), drag left = zoom IN (shorter range)
            let span = props.range[1] - props.range[0]
            let k = 1 + (dx / width) * 2
            let newSpan = span * k
            let minSpan = interval * minZoom
            let maxSpan = interval * maxZoom
            newSpan = Utils.clamp(newSpan, minSpan, maxSpan)

            let anchor = props.range[1]
            let r0 = anchor - newSpan
            let l = data.length - 1
            let tMin = mainLayout.ti(data[l][0], l) - interval * 5.5
            props.range[0] = Utils.clamp(r0, -Infinity, tMin)

            // Throttle: emit at most once per frame to avoid layout thrashing
            if (rafPending == null) {
                rafPending = requestAnimationFrame(flushRangeChange)
            }
        })

        mc.on('panend', () => {
            if (rafPending != null) {
                cancelAnimationFrame(rafPending)
                flushRangeChange()
            }
            dragState = null
        })

        mc.on('doubletap', () => {
            let hub = DataHub.instance(props.id)
            if (!props.range?.length || !hub.mainOv?.data?.length) return
            let cfg = props.config || {}
            let defaultLen = cfg.DEFAULT_LEN ?? 50
            let interval = props.interval || 1000
            let span = interval * defaultLen
            // Anchor right edge, reset zoom to default span
            props.range[0] = props.range[1] - span
            events.emit('range-changed', props.range)
            update()
        })
    }

    function update() {
        if (disposed || !layout.botbar || !ctx) return

        bb.body(props, layout, ctx)

        // applyShaders()

        if (props.cursor.x && props.cursor.ti !== undefined && showPanel) {
            bb.panel(props, layout, ctx)
        }
    }

    function resizeWatch() {
        let botbar = layout.botbar
        if (disposed || !canvas || !botbar) return
        if (dpr.resize(canvas, ctx, botbar.width, botbar.height)) {
            update()
        }
    }

    /*function applyShaders() {
    let props = {
        layout: layout,
        cursor: props.cursor
    }
    for (var s of props.bb_shaders) {
        ctx.save()
        s.draw(ctx, props)
        ctx.restore()
    }
}*/
</script>

<div class="nvjs-botbar" id={bbId} style={bbStyle}>
    <canvas id={canvasId} bind:this={element}></canvas>
</div>

<style>
    .nvjs-botbar {
        cursor: ew-resize;
    }
</style>
