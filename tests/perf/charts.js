import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'

const { values } = parseArgs({
    options: {
        demo: { type: 'boolean', default: false },
        baseline: { type: 'string' },
        output: { type: 'string' },
        rows: { type: 'string' },
        visible: { type: 'string' },
        samples: { type: 'string', default: '25' },
        indicator: { type: 'string' },
        dpr: { type: 'string', default: '1' },
        rounds: { type: 'string', default: '1' },
        series: { type: 'boolean', default: false }
    }
})
const demo = values.demo
    ? ['', '-indexed'].map(suffix =>
          JSON.parse(readFileSync(`data/data-ohlcv-rsi${suffix}.json`, 'utf8'))
      )
    : null
const rows = demo ? demo[0].panes[0].overlays[0].data.length : Number(values.rows ?? 100000)
const visible = Number(values.visible ?? (demo ? 50 : 5000))
const samples = Number(values.samples)
const indicator = demo ? 'demo' : (values.indicator ?? 'SMA')
const series = values.series
if (demo) {
    assert.ok(
        !values.rows && !series && !values.indicator,
        'The demo uses its own data and indicators'
    )
    assert.equal(demo[1].panes[0].overlays[0].data.length, rows)
} else {
    assert.ok(['SMA', 'BB', 'none'].includes(indicator))
}
const dpr = Number(values.dpr)
const rounds = Number(values.rounds)
assert.ok([rows, visible, samples, rounds].every(Number.isSafeInteger))
assert.ok(rounds > 0 && Number.isFinite(dpr) && dpr >= 1)
assert.ok(samples > 0 && visible >= 20 && rows >= visible + 200)

// Runs inside Chromium against the production bundle, including the real indicator worker.
async function measure({ rows, visible, samples, indicator, indexBased, series, example }) {
    const warmup = 10
    const start = Date.UTC(2024, 0, 1)
    const minute = 60000
    const time = i => start + i * minute
    const data =
        example?.panes[0].overlays[0].data ??
        Array.from({ length: rows }, (_, i) => {
            const open = 100 + 5 * Math.sin(i / 100) + Math.cos(i / 19)
            const close = open + Math.sin(i * 3.2)
            return [
                time(i),
                open,
                Math.max(open, close) + 1,
                Math.min(open, close) - 1,
                close,
                100 + (i % 53)
            ]
        })
    const position = indexBased ? i => i : i => data[i][0]
    for (const pane of example?.panes ?? []) {
        pane.overlays ??= []
        pane.overlays.push({ type: 'RangeTool', data: [], settings: { zIndex: 1000 } })
    }
    const chart = new window.NightVision.NightVision('chart', {
        width: 1000,
        height: 500,
        indexBased,
        colors: { candleUp: '#00ff00', candleDw: '#ff0000' },
        config: { CANDLE_TIME: false },
        data: example ?? {
            panes: [
                {
                    overlays: [{ type: 'Candles', data, settings: { precision: 2 } }],
                    scripts:
                        indicator === 'none' ? [] : [{ type: indicator, props: { length: 20 } }]
                }
            ]
        }
    })
    await Promise.resolve()
    await chart.comp.getChart().whenReady()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const contexts = [...document.querySelectorAll('#chart canvas')].map(c => c.getContext('2d'))
    const grid = document.querySelector('.nvjs-grid canvas').getContext('2d')
    const result = {}
    let frames = 0
    chart.events.on('bench:$chart-update', () => frames++)
    async function flush(drain = true) {
        // Drain the pending update once per operation, without waiting for the display refresh.
        if (drain) chart.update('layout', { immediate: true, layout: false, cursorOnly: true })
        await Promise.resolve()
        // Force deferred canvas work to finish before stopping the timer.
        for (const ctx of contexts) ctx.getImageData(0, 0, 1, 1)
    }
    async function run(name, change, drain = true) {
        const timings = []
        const before = frames
        for (let i = 0; i < warmup + samples; i++) {
            const t = performance.now()
            await change(i)
            await flush(drain)
            if (i >= warmup) timings.push(performance.now() - t)
            if (name === 'cursor' && !chart.cursor.values[0][0]) throw Error('Missing cursor data')
        }
        if (drain && frames - before !== samples + warmup) {
            throw Error(`Expected one redraw per ${name} sample`)
        }
        result[name] = timings
    }

    function range(end, count) {
        chart.range = [position(end - count + 1), position(end)]
    }
    const last = rows - 1
    await run('pan', i => range(last - 150 + ((i * 7) % 120), visible))
    await run('zoom', i => range(last, Math.round(visible * (0.9 + 0.1 * Math.cos(i / 4)))))
    range(last, visible)
    await flush()
    if (chart.hub.mainOv.dataSubset.length !== visible + 1) throw Error('Unexpected candle count')
    const pointerSpan = Math.floor(chart.layout.main.width) - 20
    await run('cursor', i => {
        chart.cursor = {
            gridId: 0,
            visible: true,
            x: 10 + ((i * 37) % pointerSpan),
            y: 120 + (i % 100)
        }
    })
    const [ts, open, high, low, close, volume] = data[last]
    const update = example
        ? i => [ts, open, high, low, close + (high - close) * Math.abs(Math.sin(i)), volume + i]
        : i => [ts, 100, 103, 97, 100 + Math.sin(i), 150 + i]
    await run('live', i => chart.updateCandle(update(i)))
    const revised = update(warmup + samples - 1)
    if (chart.hub.mainOv.dataSubset.at(-1)[5] !== revised[5]) throw Error('Stale candle')
    if (example) {
        const overlays = chart.hub.allOverlays()
        const lagging = overlays.find(ov => ov.type === 'Spline')
        if (lagging?.data.at(-1)[1] !== revised[4] || overlays.filter(ov => ov.prod).length !== 5) {
            throw Error('Missing demo indicators or stale Ichimoku value')
        }
    } else if (indicator !== 'none') {
        const output = chart.hub.allOverlays().find(ov => ov.prod)
        const mean = data.slice(-20).reduce((sum, row) => sum + row[4], 0) / 20
        const actual = output.data.at(-1)[indicator === 'BB' ? 2 : 1]
        if (!(Math.abs(actual - mean) < 1e-8)) throw Error('Stale indicator')
    }
    const pixels = grid.getImageData(0, 0, grid.canvas.width, grid.canvas.height).data
    let candles = 0
    for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] > 200 && pixels[i + 2] < 20 && (pixels[i] > 230 || pixels[i + 1] > 230))
            candles++
    }
    if (candles < 100) throw Error('Missing candle pixels')
    if (series) {
        // setSeries already performs an immediate full update and resets the range.
        await run('setSeries', () => chart.setSeries(data), false)
        const copy = chart.hub.mainOv.data
        if (copy.length !== rows || copy[0] === data[0] || copy.at(-1)[0] !== time(last)) {
            throw Error('Series was not replaced')
        }
    }
    chart.destroy()
    return result
}

const browser = await chromium.launch({
    executablePath:
        process.env.CHROMIUM_PATH ||
        (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined)
})
async function benchmark(path, indexBased) {
    const page = await browser.newPage({ deviceScaleFactor: dpr })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
        if (message.type() === 'error' || message.text().includes('draw error'))
            errors.push(message.text())
    })
    try {
        // Use an isolated document for sub-millisecond timing. No server is needed.
        await page.route('http://localhost/**', route =>
            route.fulfill({
                contentType: 'text/html',
                headers: {
                    'Cross-Origin-Opener-Policy': 'same-origin',
                    'Cross-Origin-Embedder-Policy': 'require-corp'
                },
                body: '<!doctype html><link rel="icon" href="data:,"><div id="chart"></div>'
            })
        )
        await page.goto('http://localhost/')
        await page.addScriptTag({ path })
        const result = await page.evaluate(measure, {
            rows,
            visible,
            samples,
            indicator,
            indexBased,
            example: demo?.[Number(indexBased)],
            series
        })
        assert.deepEqual(errors, [])
        return result
    } finally {
        await page.close()
    }
}

function summarize(times) {
    const sorted = [...times].sort((a, b) => a - b)
    return {
        median: sorted[Math.ceil(sorted.length * 0.5) - 1],
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
        samples: times
    }
}

try {
    const report = { chromium: browser.version(), rows, visible, indicator, dpr, rounds, samples }
    console.log(
        `Chromium ${browser.version()}, DPR ${dpr}, ${rows} candles, ${visible} visible, indicator ${indicator}, ${rounds} × ${samples} samples`
    )
    for (const indexBased of [false, true]) {
        const candidates = [{ path: 'dist/night-vision.umd.cjs', results: {} }]
        if (values.baseline) candidates.unshift({ path: values.baseline, results: {} })
        for (let i = 0; i < rounds; i++) {
            // Alternate order to limit bias from machine load and browser warmup.
            for (const { path, results } of i % 2 ? [...candidates].reverse() : candidates) {
                const run = await benchmark(path, indexBased)
                for (const [name, times] of Object.entries(run))
                    (results[name] ??= []).push(...times)
            }
        }
        const table = {}
        const measurements = {}
        for (const [name, times] of Object.entries(candidates.at(-1).results)) {
            const current = summarize(times)
            const baseline = values.baseline && summarize(candidates[0].results[name])
            const speedup = baseline && baseline.median / current.median
            measurements[name] = { current, baseline, speedup }
            table[name] = {
                ...(baseline && { 'baseline ms': baseline.median.toFixed(3) }),
                'median ms': current.median.toFixed(3),
                'p95 ms': current.p95.toFixed(3),
                ...(baseline && { speedup: speedup.toFixed(2) + 'x' })
            }
        }
        report[indexBased ? 'index' : 'time'] = measurements
        console.log(indexBased ? 'Index-based' : 'Time-based')
        console.table(table)
    }
    if (values.output) writeFileSync(values.output, JSON.stringify(report, null, 2) + '\n')
} finally {
    await browser.close()
}
