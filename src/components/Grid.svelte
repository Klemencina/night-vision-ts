<script>
    // Grid is the component that builds the actuall chart.
    // ~ Information flow ~
    // Input: props (tf, range, ...), overlay scripts, data
    // Output: bunch of renderers, each for different context

    import { onMount, onDestroy, untrack } from 'svelte'
    import Scripts from '../core/scripts'
    import DataHub from '../core/dataHub'
    import MetaHub from '../core/metaHub'
    import Events from '../core/events'
    import OverlayEnv from '../core/navy/overlayEnv'
    import Layer from '../core/layer'
    import Pointer from '../core/input/pointer'
    import Keyboard from '../core/input/keyboard'
    import Crosshair from '../core/primitives/crosshair'
    import Grid from '../core/primitives/grid'
    import Trackers from '../core/primitives/trackers'

    // Renderers
    import Canvas from '../components/renderers/Canvas.svelte'

    let { id, props, layout } = $props()
    let chartId = untrack(() => props.id)

    export function getLayers() {
        return layers
    }

    let hub = DataHub.instance(chartId)
    let meta = MetaHub.instance(chartId)
    let events = Events.instance(chartId)
    let scripts = Scripts.instance(chartId)

    let layers = $state([])
    let renderers = $state([])
    let input = $state(null)
    let keyboard = $state(null)
    let disposed = false
    let attachTimer = null
    let generation = 0
    let scrollLocked = false // By a drawing tool

    // EVENT INTEFACE
    $effect(() => {
        const subscriptionId = `grid-${id}`
        events.on(`${subscriptionId}:update-grid`, update)
        events.on(`${subscriptionId}:update-cursor-grid`, updateCursor)
        events.on(`${subscriptionId}:remake-grid`, make)
        events.on(`${subscriptionId}:propagate`, propagate)
        events.on(`${subscriptionId}:run-grid-task`, onTask)
        events.on(`${subscriptionId}:update-view`, view => input?.updateView(view))
        events.on(`${subscriptionId}:scroll-lock`, flag => (scrollLocked = flag))
        return () => {
            events.off(subscriptionId)
        }
    })

    let style = $derived(`
    width: ${layout.width}px;
    height: ${layout.height}px;
    background: ${props.colors.back};
    margin-left: ${layout.sbMax[0]}px;
`)

    onMount(() => {
        make('mounted')
        keyboard = new Keyboard(`grid-${id}`, events)
    })

    onDestroy(() => {
        disposed = true
        generation++
        clearTimeout(attachTimer)
        attachTimer = null
        keyboard?.off()
        detachInputs()
        destroyLayers()
    })

    function make() {
        if (disposed || !hub.panes()[id]) return
        const currentGeneration = ++generation
        clearTimeout(attachTimer)
        attachTimer = null

        // console.log(`Grid ${id} re-made`)

        // A refresh resets drawing tools and their scroll lock. End their press
        // too, or the rest of it would move the chart.
        if (input?.toolPress || (scrollLocked && !meta.scrollLock)) {
            scrollLocked = false
            detachInputs()
        }
        destroyLayers()

        layers = makeLayers()
        renderers = mergeByCtx()
        input?.layersReplaced()

        // Attach input to the last renderer
        let last = renderers[renderers.length - 1]
        if (last)
            attachTimer = setTimeout(() => {
                attachTimer = null
                if (!disposed && currentGeneration === generation && last.ref) {
                    // Canvases outlive a remake, so a drag in progress can too
                    if (input && last.ref.getInput() === input) {
                        input.refresh(props)
                        return
                    }
                    detachInputs()
                    last.ref.attach((input = new Pointer()))
                }
            })
    }

    // Detach inputs from previous "last" renderer
    function detachInputs() {
        for (var rr of renderers) {
            rr.ref?.detach()
        }
        input = null
    }

    // Call destroy() function on each layer
    function destroyLayers() {
        const previous = layers
        layers = []
        for (const layer of previous) {
            try {
                layer.overlay.destroy()
            } catch (error) {
                console.warn(`Layer ${id}.${layer.id} destroy error:`, error)
            }
            try {
                layer.env.destroy()
            } catch (error) {
                console.warn(`Layer ${id}.${layer.id} cleanup error:`, error)
            }
        }
    }

    // Take data + scripts and form new layers
    function makeLayers() {
        let list = hub.panes()[id].overlays || []
        let newLayers = []

        for (var i = 0; i < list.length; i++) {
            let ov = list[i]

            // Search for overlay prefab by type
            let prefab = scripts.prefabs[ov.type]
            if (!prefab) continue

            let l = new Layer(i, ov.name, props.id)
            let z = ov.settings.zIndex
            l.zIndex = z ?? (ov.main ? 0 : -1)

            // Create overlay environment
            let env = new OverlayEnv(i, ov, layout, props)

            l.overlay = prefab.make(env)
            l.env = env
            l.ovSrc = ov
            l.ctxType = prefab.ctx
            l.redrawOnCursor = prefab.redrawOnCursor !== false
            l.bundledType = prefab.bundled ? prefab.name : ''
            env.overlay = l.overlay // make a reference
            meta.exctractFrom(l.overlay)
            newLayers.push(l)

            l.overlay.init()
        }

        // TODO: make crosshair customizable
        // TODO: check order if overlay list is changed
        // TODO: switch Grid/X from the pane settings
        newLayers.push(new Crosshair(i++, props.id))
        newLayers.push(new Grid(i++, props.id))
        newLayers.push(new Trackers(i++, props, id))
        newLayers.sort((l1, l2) => l1.zIndex - l2.zIndex)

        // Submit meta-info to the hub (yRanges ...)
        meta.finish()

        return newLayers
    }

    // Merge layers by context type
    // (send to the same renderer)
    function mergeByCtx() {
        let rrs = [] // renderer list
        let lastCtx = null

        for (var l of layers) {
            if (l.ctxType !== lastCtx) {
                // Renderer descriptor
                var last = {
                    ctxType: l.ctxType,
                    layers: [],
                    id: rrs.length,
                    ref: null // Renderer reference
                }
                rrs.push(last)
                lastCtx = l.ctxType
            }
            // Add layer to the last renderer
            last.layers.push(l)
        }
        return rrs
    }

    // Update all renderers
    function updateCursor($layout = layout) {
        update($layout, true)
    }

    function update($layout = layout, cursorOnly = false) {
        if (disposed) return
        input?.setLayout($layout)
        for (var l of layers) {
            // Update environment variables
            l.env.update(l.ovSrc, $layout, props)
            l.update()
        }
        // Prevent drawing before meta data extracted
        // from the scripts
        // if (!meta.ready) return
        // Now draw
        for (var rr of renderers) {
            events.emitSpec(`rr-${id}-${rr.id}`, cursorOnly ? 'update-cursor-rr' : 'update-rr', $layout)
        }
    }

    function propagate(e) {
        if (disposed) return
        let { name, event } = e
        for (var layer of layers) {
            if (layer.overlay[name]) {
                layer.overlay[name](event)
            }
            if (layer.env.$core) {
                const mouse = layer.env.$core.mouse
                const keys = layer.env.$core.keys
                mouse.emit(name, event)
                keys.emit(name, event)
            }
        }
    }

    // Perform various task over layers / renderers
    function onTask(event) {
        if (disposed) return
        event.handler(layers, renderers, { update })
    }
</script>

<div class="nvjs-grid" {style}>
    {#each renderers as rr}
        {#if rr.ctxType === 'Canvas'}
            <Canvas {id} bind:this={rr.ref} {layout} {props} {rr} />
        {/if}
    {/each}
</div>

<style>
</style>
