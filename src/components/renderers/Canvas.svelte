<script>
    // CanvasJS renderer. Displays layers
    // ~ Information flow ~
    // Input: props, layout, layers (data+overlay), Input object
    // Output: Graphix

    import { onMount, onDestroy, untrack } from 'svelte'
    import Events from '../../core/events'
    import dpr from '../../stuff/dprCanvas'
    import whenAttached from '../../stuff/whenAttached'
    import { copyInputs, layersBelowTools, sameInputs } from '../../core/cursorCache'

    let { id, props = {}, rr = {}, layout: initialLayout = {} } = $props()

    let chartId = untrack(() => props.id)
    let events = Events.instance(chartId)
    let layout = $state.raw(untrack(() => initialLayout))
    let disposed = false
    let setupFrame = null
    let waiting = null // Observer of a canvas outside the document
    let attachFrame = null
    let skipped = false // No size or not attached at the first setup
    // Limit the extra bitmap to 32 MiB of RGBA pixels per renderer.
    const maxCachePixels = 8 * 1024 * 1024
    let cacheCanvas = null
    let cacheContext = null
    let cachedLayers = null
    let cachedLayout = null
    let cachedStates = []
    let cachedInputs = null
    let toolLayers = [] // Reused layers of a pane with a drawing tool
    let toolsRejected = false // Draw everything until the next update

    let rrUpdId = $derived(`rr-${id}-${rr.id}`)
    let gridUpdId = $derived(`grid-${id}`)
    let rrId = $derived(`${props.id}-rr-${id}-${rr.id}`)
    let canvasId = $derived(`${props.id}-canvas-${id}-${rr.id}`)

    // TODO: separate renderer, meaning it's not bundled with
    // other overlay and can be update separately
    // EVENT INTERFACE
    $effect(() => {
        const subscriptionId = rrUpdId
        events.on(`${subscriptionId}:update-rr`, update)
        events.on(`${subscriptionId}:update-cursor-rr`, updateCursor)
        events.on(`${subscriptionId}:run-rr-task`, onTask)
        return () => {
            events.off(subscriptionId)
        }
    })

    let rrStyle = $derived(`
    left: ${layout.sbMax[0]}px;
    top: ${layout.offset || 0}px;
    position: absolute;
    height: ${layout.height}px;
}`)
    let width = $derived(layout.width)
    let height = $derived(layout.height)

    // Watch for resize
    $effect(() => {
        if (width && height) {
            resizeWatch()
        }
    })

    let element = $state(null) // Bound canvas, set up as `canvas`
    let canvas = $state(null) // Canvas ref
    let ctx = $state(null) // Canvas context
    let input = $state(null) // Input attacher to the renderer

    onMount(() => {
        document.addEventListener('visibilitychange', invalidateCache)
        if (layout.drawOnMount) {
            setup()
            update()
        } else scheduleSetup()
    })

    onDestroy(() => {
        disposed = true
        waiting?.disconnect()
        if (setupFrame !== null) cancelAnimationFrame(setupFrame)
        setupFrame = null
        document.removeEventListener('visibilitychange', invalidateCache)
        releaseCache()
        detach()
    })

    function scheduleSetup() {
        if (disposed || waiting || setupFrame !== null) return
        setupFrame = requestAnimationFrame(() => {
            setupFrame = null
            if (!disposed) setup()
        })
    }

    // Attach an input object
    // Remove input listeners on renderer dostroy() event
    export function attach($input) {
        if (disposed) {
            $input.destroy()
            return
        }
        if (input !== $input) detach()
        input = $input
        if (!canvas) {
            if (attachFrame !== null) return
            attachFrame = requestAnimationFrame(() => {
                attachFrame = null
                // An empty grid has no canvas yet, setup() attaches the input later
                if (!disposed && canvas && input === $input) attach($input)
            })
            return
        }
        if (attachFrame !== null) cancelAnimationFrame(attachFrame)
        attachFrame = null
        $input.setup({
            id,
            canvas,
            ctx,
            props,
            layout,
            rrUpdId,
            gridUpdId
        }).catch(error => {
            if (!disposed && input === $input) {
                detach()
                console.warn('Pointer setup failed:', error)
            }
        })
    }

    export function detach() {
        if (attachFrame !== null) cancelAnimationFrame(attachFrame)
        attachFrame = null
        const previous = input
        input = null
        previous?.destroy()
    }

    export function getInput() {
        return input
    }

    function setup() {
        if (disposed) return
        if (!layout.width || !layout.height) {
            skipped = true
            return
        }
        waiting = whenAttached(element, () => {
            waiting = null
            setup()
        })
        if (waiting) {
            skipped = true
            return
        }
        ;[canvas, ctx] = dpr.setup(element, layout.width, layout.height)
        // Updates and input that came before the canvas was ready
        if (skipped) {
            update()
            // Sidebars show the values tracked by the grid layers
            events.emitSpec(`sb-${id}-left`, 'update-sb', layout)
            events.emitSpec(`sb-${id}-right`, 'update-sb', layout)
        }
        if (input && attachFrame === null) attach(input)
    }

    function updateCursor($layout = layout) {
        update($layout, true)
    }

    function update($layout = layout, cursorOnly = false) {
        if (disposed) return
        layout = $layout

        if (!ctx || !layout) return
        const resized = dpr.resize(canvas, ctx, layout.width, layout.height)
        if (!cursorOnly || resized) {
            invalidateCache()
            toolsRejected = false
        }
        const prefix = cacheablePrefix()
        if (!prefix) releaseCache()

        let start = 0
        let inputs = null
        if (prefix && cursorOnly && cacheMatches()) {
            restoreCache(prefix)
            start = prefix
        } else {
            // Copy before drawing, so a value that changes in between is noticed.
            if (cursorOnly && toolLayers.length) inputs = copyInputs(toolLayers, props)
            ctx.clearRect(0, 0, layout.width, layout.height)
        }
        let cacheable = true
        for (let i = start; i < rr.layers.length; i++) {
            cacheable = drawLayer(rr.layers[i]) && cacheable
            // Pans, zooms and ticks invalidate the bitmap on every frame.
            // Save it only when the cursor starts moving over a stable view.
            if (cursorOnly && prefix && i + 1 === prefix) {
                if (cacheable) captureCache(inputs)
            }
        }
        if (!cacheable) {
            invalidateCache()
            toolsRejected ||= toolLayers.length > 0
        }

        // TODO: css thing didn't work, coz canvas draws
        // through the border somehow. See Pane.svelte
        if (id > 0) upperBorder()
    }

    function drawLayer(layer) {
        if (!layer.display) return true
        ctx.save()
        if (layer.opacity != null) ctx.globalAlpha = layer.opacity
        try {
            layer.overlay.draw(ctx)
            return true
        } catch (error) {
            console.warn(`Layer ${id}.${layer.id} draw error:`, error)
            return false
        } finally {
            ctx.globalAlpha = 1
            ctx.restore()
        }
    }

    function cacheablePrefix() {
        toolLayers = []
        if (!canvas.width || !canvas.height || canvas.width * canvas.height > maxCachePixels) {
            return 0
        }
        const prefix = staticPrefix()
        // Under the drawing tools, limit the bitmaps of all panes together.
        const scale = canvas.width / layout.width
        if (prefix || toolsRejected ||
            props.width * props.height * scale * scale > maxCachePixels) return prefix
        toolLayers = layersBelowTools(rr.layers)
        if (cachedInputs && toolLayers.length && !sameInputs(toolLayers, props, cachedInputs)) {
            // Data edited in place. Its owner may keep editing it.
            toolsRejected = true
            toolLayers = []
        }
        return toolLayers.length
    }

    function staticPrefix() {
        let prefix = 0
        let dynamic = false
        let visibleData = false
        for (const layer of rr.layers) {
            if (layer.ovSrc) {
                if (layer.redrawOnCursor !== false) return 0
                visibleData = visibleData || layer.display
            }
            if (layer.redrawOnCursor === false) {
                if (dynamic) return 0
                prefix++
            } else {
                dynamic = true
            }
        }
        return visibleData ? prefix : 0
    }

    function cacheMatches() {
        if (!cacheCanvas || cachedLayers !== rr.layers || cachedLayout !== layout ||
            cacheContext.isContextLost?.() ||
            cacheCanvas.width !== canvas.width || cacheCanvas.height !== canvas.height ||
            cachedStates.length !== rr.layers.length) return false
        for (let i = 0; i < rr.layers.length; i++) {
            const layer = rr.layers[i]
            const state = cachedStates[i]
            if (state.layer !== layer || state.draw !== layer.overlay.draw ||
                state.display !== layer.display || state.opacity !== layer.opacity ||
                state.show !== layer.show || state.redrawOnCursor !== layer.redrawOnCursor) return false
        }
        return true
    }

    // Erase the previous crosshair, peer guide and price lines. Copying these
    // strips avoids moving a full HiDPI bitmap for every pointer event.
    function restoreCache(prefix) {
        const scale = ctx.getTransform().a
        const pad = Math.ceil(scale / 2) + 1
        const size = pad * 2 + 1
        ctx.save()
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        if (id > 0) restoreRect(0, 0, canvas.width, size)
        for (let i = prefix; i < rr.layers.length; i++) {
            const lines = rr.layers[i].drawnLines
            if (!lines) {
                ctx.globalCompositeOperation = 'copy'
                ctx.drawImage(cacheCanvas, 0, 0)
                break
            }
            for (const x of lines.x) {
                restoreRect(Math.floor(x * scale) - pad, 0, size, canvas.height)
            }
            for (const y of lines.y) {
                restoreRect(0, Math.floor(y * scale) - pad, canvas.width, size)
            }
        }
        ctx.restore()
    }

    function restoreRect(x, y, w, h) {
        const left = Math.max(0, x)
        const top = Math.max(0, y)
        const width = Math.min(canvas.width, x + w) - left
        const height = Math.min(canvas.height, y + h) - top
        if (!(width > 0 && height > 0)) return
        ctx.clearRect(left, top, width, height)
        ctx.drawImage(cacheCanvas, left, top, width, height, left, top, width, height)
    }

    function captureCache(inputs) {
        if (toolLayers.length && !inputs) {
            toolsRejected = true
            releaseCache()
            return
        }
        if (!cacheCanvas) {
            cacheCanvas = document.createElement('canvas')
            cacheContext = cacheCanvas.getContext('2d')
            cacheCanvas.addEventListener('contextlost', releaseCache)
        }
        if (!cacheContext || cacheContext.isContextLost?.()) {
            releaseCache()
            return
        }
        if (cacheCanvas.width !== canvas.width) cacheCanvas.width = canvas.width
        if (cacheCanvas.height !== canvas.height) cacheCanvas.height = canvas.height
        cacheContext.globalCompositeOperation = 'copy'
        cacheContext.drawImage(canvas, 0, 0)
        cachedInputs = inputs
        cachedLayers = rr.layers
        cachedLayout = layout
        cachedStates = rr.layers.map(layer => ({
            layer,
            draw: layer.overlay.draw,
            display: layer.display,
            opacity: layer.opacity,
            redrawOnCursor: layer.redrawOnCursor,
            show: layer.show
        }))
    }

    function invalidateCache() {
        cachedLayers = null
        cachedLayout = null
        cachedStates = []
        cachedInputs = null
    }

    function releaseCache() {
        invalidateCache()
        if (cacheCanvas) {
            cacheCanvas.removeEventListener('contextlost', releaseCache)
            cacheCanvas.width = 0
            cacheCanvas.height = 0
        }
        cacheCanvas = null
        cacheContext = null
    }

    // Perform various tasks
    function onTask(event) {
        if (disposed) return
        invalidateCache()
        event.handler(canvas, ctx, input)
    }

    // Upper grid splitter (line)
    function upperBorder() {
        ctx.strokeStyle = props.colors.scale
        ctx.beginPath()
        ctx.moveTo(0, 0.5)
        ctx.lineTo(layout.width, 0.5)
        ctx.stroke()
    }

    // TODO: potential performance improvement
    function resizeWatch() {
        if (disposed) return
        if (!canvas) return scheduleSetup()
        if (dpr.resize(canvas, ctx, layout.width, layout.height)) {
            update()
        }
    }
</script>

<div id={rrId} style={rrStyle} class="nvjs-canvas-rendrer">
    <canvas id={canvasId} bind:this={element} use:dpr.watchRestore={resizeWatch}></canvas>
</div>

<style>
    .nvjs-canvas-rendrer {
    }
</style>
