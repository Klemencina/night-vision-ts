import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, firefox, webkit } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const browserName = process.env.NIGHT_VISION_BROWSER || 'chromium'
const browserType = { chromium, firefox, webkit }[browserName]
if (!browserType) throw new Error(`Unsupported browser: ${browserName}`)
let temporary
let server
let browser
let origin

before(
    async () => {
        temporary = await mkdtemp(join(tmpdir(), 'night-vision-browser-'))
        const packed = JSON.parse(
            execFileSync(
                'npm',
                ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary],
                { cwd: root, encoding: 'utf8' }
            )
        )
        const [tarball] = Object.values(packed)
        execFileSync('tar', ['-xzf', join(temporary, tarball.filename), '-C', temporary])
        const packageRoot = join(temporary, 'package')
        const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
        const entry = pkg.exports['.'].import.default.replace(/^\.\//, '/')
        const umd = pkg.unpkg.replace(/^\.\//, '/')
        const fixture = await readFile(join(root, 'tests/browser/fixture.js'))

        // Serve only files from the tarball, never the source tree or local dist.
        server = createServer(async (request, response) => {
            try {
                const url = new URL(request.url, 'http://localhost')
                if (url.pathname === '/') {
                    response.setHeader('Content-Type', 'text/html')
                    response.end(`<!doctype html><html><head><link rel="icon" href="data:,">
                    <style>#chart { width: 900px; height: 500px; }</style>
                    <script type="importmap">${JSON.stringify({ imports: { 'night-vision-ts': entry } })}</script>
                    ${url.searchParams.get('format') === 'umd' ? `<script src="${umd}"></script>` : ''}
                    </head><body><div id="chart"></div>
                    <script type="module" src="/fixture.js"></script></body></html>`)
                    return
                }
                if (url.pathname === '/fixture.js') {
                    response.setHeader('Content-Type', 'text/javascript')
                    response.end(fixture)
                    return
                }
                const file = resolve(packageRoot, `.${decodeURIComponent(url.pathname)}`)
                if (!file.startsWith(packageRoot + sep)) {
                    response.writeHead(403).end()
                    return
                }
                const content = await readFile(file)
                response.setHeader(
                    'Content-Type',
                    /\.(js|cjs)$/.test(file) ? 'text/javascript' : 'application/octet-stream'
                )
                response.end(content)
            } catch {
                response.writeHead(404).end()
            }
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        origin = `http://127.0.0.1:${server.address().port}`
        const executablePath =
            browserName === 'chromium'
                ? process.env.CHROMIUM_PATH ||
                  (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined)
                : undefined
        browser = await browserType.launch({ executablePath, headless: true })
        console.log(
            `Browser: ${browserName} ${browser.version()}; package: ${pkg.name}@${pkg.version}`
        )
    },
    { timeout: 60000 }
)

after(async () => {
    await browser?.close()
    if (server) await new Promise(resolve => server.close(resolve))
    if (temporary) await rm(temporary, { recursive: true, force: true })
})

async function waitForChart(page) {
    await page.waitForFunction(
        () => {
            const last = window.indicator()?.data.at(-1)
            return last && Number.isFinite(last[1]) && window.hasCandlePixels()
        },
        null,
        { timeout: 15000 }
    )
}

async function checkSma(page) {
    const result = await page.evaluate(() => ({
        actual: window.indicator().data.at(-1)[1],
        expected: window.expectedSma()
    }))
    assert.ok(Math.abs(result.actual - result.expected) < 1e-8, JSON.stringify(result))
}

async function createSyncPair(t, { indexBased = true, offsets = [0, 30, 50, 90, 147, 500], config = {} } = {}) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1 })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    t.after(async () => {
        await page.close()
        assert.deepEqual(errors, [])
    })
    await page.goto(origin)
    await page.evaluate(async ({ indexBased, offsets, config }) => {
        const { NightVision } = await import('night-vision-ts')
        const epoch = 1704067200000
        const rows = offsets => offsets.map((seconds, i) => [epoch + seconds * 1000, 100 + i, 110 + i, 90 + i, 103 + i])
        const sourceRows = rows(offsets)
        const peerRows = rows([10, 20, 40, 60, 90, 120, 155])
        const candle = data => ({ type: 'Candles', data })
        const create = (id, panes) => {
            const target = document.createElement('div')
            document.getElementById('chart').append(target)
            return new NightVision(target, {
                id, width: 680, height: 250, indexBased, config, colors: { cross: '#ff00ff' },
                data: { panes: panes.map(overlays => ({ overlays })) }
            })
        }
        const source = create('source', [[candle(sourceRows)]])
        const peer = create('peer', [[candle(peerRows)], [candle(peerRows), { ...candle(peerRows), indexOffset: 2 }]])
        await Promise.all([source.setSeries(sourceRows), peer.setSeries(peerRows)])

        const sourceTimes = []
        const rowTimes = []
        const peerTimes = []
        source.events.on('sync:$cursor-update', ({ timestampMs, values }) => {
            sourceTimes.push(timestampMs)
            rowTimes.push(values?.[0]?.[0]?.[0] ?? null)
            peer.setCrosshairAtTime(timestampMs)
        })
        peer.events.on('sync:$cursor-update', ({ timestampMs }) => {
            peerTimes.push(timestampMs)
            source.setCrosshairAtTime(timestampMs)
        })
        const guides = () => [...document.querySelectorAll('#peer .nvjs-grid canvas')].map(canvas => {
            const { width, height } = canvas
            if (!width || !height) return []
            const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data
            const counts = new Uint32Array(width)
            for (let i = 0; i < pixels.length; i += 4) {
                if (pixels[i] === 255 && pixels[i + 1] === 0 && pixels[i + 2] === 255) {
                    counts[(i / 4) % width]++
                }
            }
            return [...counts.keys()].filter(x => counts[x] > height / 4)
        })
        window.syncPair = { epoch, rows, source, peer, sourceTimes, rowTimes, peerTimes, guides }
    }, { indexBased, offsets, config })

    // The grid attaches its pointer handlers asynchronously after setSeries rebuilds it.
    await page.waitForFunction(() => document.querySelector('#source .nvjs-grid canvas')?.style.touchAction === 'none')
    const hover = async ti => {
        const [x, y] = await page.evaluate(ti => {
            const { source } = window.syncPair
            const bounds = document.querySelector('#source .nvjs-grid canvas').getBoundingClientRect()
            return [bounds.x + Math.ceil(source.layout.main.time2x(ti)) + 1, bounds.y + 40]
        }, ti)
        await page.mouse.move(x, y)
        return [x, y]
    }
    const expectSelection = async time => {
        const selection = await page.evaluate(() => {
            const { sourceTimes, rowTimes } = window.syncPair
            return { timestampMs: sourceTimes.at(-1), rowTime: rowTimes.at(-1) }
        })
        assert.deepEqual(selection, { timestampMs: time, rowTime: time })
    }
    const expectGuide = async ti => {
        try {
            await page.waitForFunction(ti => {
                const { guides, peer } = window.syncPair
                const x = ti === null ? null : Math.floor(peer.layout.main.time2x(ti))
                const panes = guides()
                return panes.length === 2 && panes.every(xs => x === null ? !xs.length : xs.length === 1 && xs[0] === x)
            }, ti, { timeout: 5000 })
        } catch (error) {
            const state = await page.evaluate(ti => {
                const { guides, peer, sourceTimes, peerTimes } = window.syncPair
                return { expectedX: ti === null ? null : peer.layout.main.time2x(ti), guides: guides(), sourceTimes, peerTimes }
            }, ti)
            throw new Error(`Unexpected crosshair position: ${JSON.stringify(state)}`, { cause: error })
        }
    }

    const epoch = await page.evaluate(() => window.syncPair.epoch)
    return { page, epoch, hover, expectGuide, expectSelection }
}

test('syncs the hovered timestamp across irregular charts', { timeout: 60000 }, async t => {
    const { page, epoch, hover, expectGuide } = await createSyncPair(t)
    const range = await page.evaluate(() => [...window.syncPair.peer.range])
    await hover(3)
    await expectGuide(4)
    assert.deepEqual(await page.evaluate(() => [...window.syncPair.peer.range]), range)
    await hover(4)
    await expectGuide(6)
    await hover(2)
    await expectGuide(2) // 50 seconds is midway between 40 and 60.

    await page.evaluate(() => { window.syncPair.peer.range = [3, 11] })
    await expectGuide(null)
    await page.evaluate(() => { window.syncPair.peer.range = [-2, 6] })
    await expectGuide(2)
    const offsets = await page.evaluate(async () => {
        const { peer, rows } = window.syncPair
        const added = await peer.batch(batch => batch.prependSeries(rows([5])))
        return { added, offsets: peer.hub.panes()[1].overlays.map(overlay => overlay.indexOffset) }
    })
    assert.deepEqual(offsets, { added: 1, offsets: [1, 2] })
    assert.deepEqual(await page.evaluate(() => [...window.syncPair.peer.range]), [-1, 7])
    await expectGuide(3)

    await hover(0)
    await expectGuide(null)
    await hover(3)
    await expectGuide(5)
    await hover(5)
    await expectGuide(null)
    await hover(2)
    await expectGuide(3)
    await page.evaluate(() => { window.syncPair.peer.indexBased = false })
    await expectGuide(epoch + 50000)
    await page.mouse.move(1000, 650)
    await expectGuide(null)

    const result = await page.evaluate(async () => {
        const { epoch, peer, peerTimes, sourceTimes, guides } = window.syncPair
        peer.cursor = { visible: true, gridId: 0, x: peer.layout.main.time2x(epoch + 90000) + 1, y: 45 }
        peer.events.emit('cursor-locked', true)
        const local = () => {
            const { x, y, locked, time, visible } = peer.cursor
            return { x, y, locked, time, visible }
        }
        const before = local()
        const frame = () => new Promise(requestAnimationFrame)
        peer.setCrosshairAtTime(epoch + 50000)
        await frame()
        const marked = local()
        const markedGuides = guides()
        peer.setCrosshairAtTime(null)
        await frame()
        const clearedGuides = guides()
        const cleared = local()
        const peerX = Math.floor(peer.layout.main.time2x(epoch + 50000))
        peer.events.emit('cursor-locked', false)
        peer.cursor = { visible: false }
        return { before, marked, cleared, markedGuides, clearedGuides, peerX, sourceTimes, peerTimes }
    })
    assert.deepEqual(result.sourceTimes, [90, 147, 50, 0, 90, 500, 50].map(seconds => epoch + seconds * 1000).concat(null))
    assert.deepEqual(result.peerTimes, [])
    assert.equal(result.before.locked, true)
    assert.equal(result.before.visible, true)
    assert.deepEqual(result.marked, result.before)
    assert.deepEqual(result.cleared, result.before)
    const localX = Math.floor(result.before.x)
    const both = [result.peerX, localX].sort((a, b) => a - b)
    assert.deepEqual(result.markedGuides, [both, both])
    assert.deepEqual(result.clearedGuides, [[localX], [localX]])

    const lockedTimes = await page.evaluate(async () => {
        const { source, sourceTimes } = window.syncPair
        const start = sourceTimes.length
        const x = source.layout.main.time2x(3) + 1
        const move = props => source.events.emit('cursor-changed', { x, y: 40, gridId: 0, ...props })
        move({ visible: true })
        source.events.emit('cursor-locked', true)
        source.events.emit('range-changed', source.range.map(index => index + 1))
        await new Promise(requestAnimationFrame)
        move({ visible: true })
        source.events.emit('cursor-changed', { visible: false })
        move({})
        source.events.emit('cursor-locked', false)
        return sourceTimes.slice(start)
    })

    await page.evaluate(() => { window.syncPair.source.indexBased = false })
    await page.waitForFunction(() => window.syncPair.source.layout?.indexBased === false)
    const moveTimeCursor = time => page.evaluate(time => {
        const { source } = window.syncPair
        const x = source.layout.main.time2x(time) + 1
        source.events.emit('cursor-changed', { x, y: 40, gridId: 0, visible: true })
    }, time)
    await moveTimeCursor(epoch + 90000)
    await expectGuide(epoch + 90000)
    await moveTimeCursor(epoch + 550000)
    const timeModeTimes = await page.evaluate(() => window.syncPair.sourceTimes.slice(-2))

    assert.deepEqual({ lockedTimes, timeModeTimes }, {
        lockedTimes: [epoch + 90000, epoch + 147000, epoch + 147000, null, null],
        timeModeTimes: [epoch + 90000, null]
    })
    await expectGuide(null)

    await page.evaluate(async () => {
        const { rows, source } = window.syncPair
        source.hub.mainOv.settings.timeFrame = 60000
        await source.setSeries(rows([10, 37, 100, 130]))
    })
    await moveTimeCursor(epoch + 70000)
    assert.equal(await page.evaluate(() => window.syncPair.sourceTimes.at(-1)), epoch + 100000)
    await expectGuide(epoch + 100000)
})

test('keeps the final irregular candle selected when the nearest grid line is beyond it', async t => {
    const { epoch, hover, expectSelection, expectGuide } = await createSyncPair(t, {
        indexBased: false, offsets: [0, 60, 155]
    })
    await hover(epoch + 155000)
    await expectSelection(epoch + 155000)
    await expectGuide(epoch + 155000)
})

test('selects the same index after fractional scrolling and a vertical mouse move', async t => {
    const { page, epoch, hover, expectSelection } = await createSyncPair(t)
    const [x, y] = await hover(3)
    await expectSelection(epoch + 90000)
    await page.evaluate(async () => {
        const { source } = window.syncPair
        source.events.emit('range-changed', source.range.map(index => index + 1.2))
        await new Promise(requestAnimationFrame)
    })
    await expectSelection(epoch + 147000)
    await page.mouse.move(x, y + 1)
    await expectSelection(epoch + 147000)
})

test('updates the selected row alongside the timestamp during a locked pan', async t => {
    const { page, epoch, hover, expectSelection } = await createSyncPair(t, {
        indexBased: false, offsets: [0, 60, 120, 180]
    })
    const [x, y] = await hover(epoch + 60000)
    await expectSelection(epoch + 60000)
    const lockedX = await page.evaluate(() => window.syncPair.source.cursor.x)
    await page.evaluate(async () => {
        const { source } = window.syncPair
        source.events.emit('cursor-locked', true)
        source.events.emit('range-changed', source.range.map(time => time + 60000))
        await new Promise(requestAnimationFrame)
    })
    await expectSelection(epoch + 120000)
    await page.mouse.move(x, y + 1)
    assert.equal(await page.evaluate(() => window.syncPair.source.cursor.x), lockedX)
    await expectSelection(epoch + 120000)
})

test('refreshes and clears the peer guide when the source changes under a stationary pointer', async t => {
    const { page, epoch, hover, expectSelection, expectGuide } = await createSyncPair(t)
    await hover(3)
    await expectGuide(4)
    await page.evaluate(async () => {
        const { source, rows } = window.syncPair
        await source.setSeries(rows([0, 30, 50, 120, 147, 500]), { resetRange: false })
    })
    await expectSelection(epoch + 120000)
    await expectGuide(5)
    await page.evaluate(() => window.syncPair.source.setSeries([]))
    await expectSelection(null)
    await expectGuide(null)
})

test('ignores offscreen neighbors when selecting a time-based candle', async t => {
    const { page, epoch, hover, expectSelection } = await createSyncPair(t, {
        indexBased: false, offsets: [0, 10, 100]
    })
    await page.evaluate(async () => {
        const { source, epoch } = window.syncPair
        source.range = [epoch + 20000, epoch + 120000]
        await new Promise(requestAnimationFrame)
    })
    await hover(epoch + 30000)
    await expectSelection(epoch + 100000)
    await page.evaluate(async () => {
        const { source, epoch } = window.syncPair
        source.events.emit('range-changed', [epoch + 20000, epoch + 80000])
        await new Promise(requestAnimationFrame)
    })
    await expectSelection(null)
})

test('keeps delayed snapping and live data refreshes silent after a programmatic range change', async t => {
    const { page, epoch, hover, expectSelection } = await createSyncPair(t, { config: { QUANTIZE_AFTER: 30 } })
    await hover(3)
    await expectSelection(epoch + 90000)
    await page.evaluate(() => {
        const { source } = window.syncPair
        source.range = source.range.map(index => index + 1.2)
        source.update('data')
    })
    await page.waitForFunction(() => {
        const { source } = window.syncPair
        return source.cursor.ti === 4 && source.cursor.x === source.layout.main.time2x(4)
    })
    const result = await page.evaluate(async () => {
        const { source, sourceTimes, rows } = window.syncPair
        await source.updateCandle(rows([510])[0])
        await new Promise(requestAnimationFrame)
        return { sourceTimes, selected: source.cursor.getValue(0, 0)[0] }
    })
    assert.deepEqual(result, { sourceTimes: [epoch + 90000], selected: epoch + 147000 })
})

test('refreshes the legend after pointer leave without restoring the peer guide', async t => {
    const { page, epoch, hover, expectGuide } = await createSyncPair(t)
    await hover(3)
    await expectGuide(4)
    await page.mouse.move(1000, 650)
    await expectGuide(null)
    const result = await page.evaluate(async () => {
        const { source, sourceTimes, epoch } = window.syncPair
        await source.updateCandle([epoch + 500000, 110, 125, 100, 123])
        await new Promise(requestAnimationFrame)
        const values = document.querySelectorAll('#source .nvjs-ll-value')
        return { sourceTimes, close: Number(values[3]?.textContent) }
    })
    assert.deepEqual(result, { sourceTimes: [epoch + 90000, null], close: 123 })
    await expectGuide(null)
})

for (const format of ['esm', 'umd']) {
    for (const indexBased of [false, true]) {
        test(
            `${format}, ${indexBased ? 'index' : 'time'} based chart`,
            { timeout: 90000 },
            async t => {
                const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
                const errors = []
                const workers = new Set()
                page.on('pageerror', error => errors.push(error.message))
                page.on('console', message => {
                    if (message.type() === 'error') errors.push(message.text())
                })
                page.on('requestfailed', request =>
                    errors.push(`${request.url()}: ${request.failure()?.errorText}`)
                )
                page.on('response', response => {
                    if (response.status() >= 400)
                        errors.push(`${response.status()} ${response.url()}`)
                })
                page.on('worker', worker => {
                    workers.add(worker)
                    worker.on('close', () => workers.delete(worker))
                })
                t.after(async () => {
                    await page.close()
                    assert.deepEqual(errors, [], 'Browser errors')
                })
                page.setDefaultTimeout(15000)
                await page.goto(`${origin}/?format=${format}`)
                await page.waitForFunction(() => typeof window.createChart === 'function')
                await page.evaluate(indexBased => window.createChart(indexBased), indexBased)
                try {
                    await waitForChart(page)
                } catch (error) {
                    console.error(
                        await page.evaluate(() => ({
                            overlays: window.chart.hub.allOverlays().map(ov => ({
                                type: ov.type,
                                prod: ov.prod,
                                last: ov.data.at(-1)
                            })),
                            pixels: window.hasCandlePixels(),
                            canvases: [...document.querySelectorAll('canvas')].map(c => [
                                c.id,
                                c.width,
                                c.height
                            ]),
                            tasks: Object.keys(window.chart.ww.tasks)
                        })),
                        errors
                    )
                    throw error
                }

                await t.test('renders candles and computes SMA in a real worker', async () => {
                    await waitForChart(page)
                    assert.equal(workers.size, 1)
                    await checkSma(page)
                })

                await t.test('updates the current candle and indicator', async () => {
                    const pixels = await page.evaluate(() => window.chartPixels())
                    await page.evaluate(async () => {
                        const row = [...window.chart.hub.mainOv.data.at(-1)]
                        row[4] += 10
                        row[2] = Math.max(row[2], row[4])
                        await window.chart.updateCandle(row)
                    })
                    await checkSma(page)
                    await page.waitForFunction(
                        pixels => window.hasCandlePixels() && window.chartPixels() !== pixels,
                        pixels
                    )
                })

                await t.test('appends a candle and updates indicator length', async () => {
                    const pixels = await page.evaluate(() => window.chartPixels())
                    const before = await page.evaluate(() => window.indicator().data.length)
                    const range = await page.evaluate(async () => {
                        const range = [...window.chart.range]
                        const rows = window.chart.hub.mainOv.data
                        const last = rows.at(-1)
                        await window.chart.updateCandle([last[0] + 60000, 190, 198, 188, 195, 2000])
                        return { before: range, after: [...window.chart.range] }
                    })
                    assert.deepEqual(range.after, range.before)
                    assert.equal(
                        await page.evaluate(() => window.indicator().data.length),
                        before + 1
                    )
                    await checkSma(page)
                    await page.waitForFunction(
                        pixels => window.hasCandlePixels() && window.chartPixels() !== pixels,
                        pixels
                    )
                })

                await t.test('replaces series and resets or preserves the range', async () => {
                    const result = await page.evaluate(async indexBased => {
                        const chart = window.chart
                        const manualRange = indexBased
                            ? [10, 30]
                            : [chart.hub.mainOv.data[10][0], chart.hub.mainOv.data[30][0]]
                        chart.range = manualRange
                        const rows = window.sampleRows(80, 1704153600000)
                        await chart.setSeries(rows, { resetRange: false })
                        const preserved = [...chart.range]
                        const first = chart.hub.mainOv.data[0][0]
                        await chart.setSeries(rows)
                        return {
                            manualRange,
                            preserved,
                            reset: [...chart.range],
                            first,
                            expectedFirst: rows[0][0]
                        }
                    }, indexBased)
                    assert.deepEqual(result.preserved, result.manualRange)
                    assert.notDeepEqual(result.reset, result.manualRange)
                    assert.equal(result.first, result.expectedFirst)
                    await checkSma(page)
                    await page.waitForFunction(() => window.hasCandlePixels())
                })

                await t.test('batches candles and indicator edits into one worker recalculation', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const original = chart.hub.mainOv.data.slice()
                        const originalPaneCount = chart.data.panes.length
                        const exec = chart.ww.exec.bind(chart.ww)
                        let runs = 0
                        chart.ww.exec = (type, ...args) => {
                            if (type === 'exec-all-scripts') runs++
                            return exec(type, ...args)
                        }
                        try {
                            const last = original.at(-1)
                            const pane = await chart.batch(batch => {
                                batch.updateCandle([last[0] + 60000, 200, 205, 195, 202, 1000])
                                batch.updateCandle([last[0] + 120000, 202, 210, 200, 208, 1200])
                                const pane = batch.addPane({ settings: { height: 1 } })
                                batch.addIndicator(pane, { type: 'SMA', props: { length: 3 } })
                                return pane
                            })
                            const output = chart.data.panes.find(item => item.uuid === pane).overlays.find(overlay => overlay.prod)
                            const rows = chart.hub.mainOv.data
                            const expected = rows.slice(-3).reduce((sum, row) => sum + row[4], 0) / 3
                            const result = { runs, rows: rows.length, expectedRows: original.length + 2,
                                panes: chart.data.panes.length, expectedPanes: originalPaneCount + 1,
                                actual: output.data.at(-1)[1], expected }
                            await chart.removePane(pane)
                            await chart.setSeries(original)
                            return result
                        } finally { chart.ww.exec = exec }
                    })
                    assert.equal(result.runs, 1)
                    assert.equal(result.rows, result.expectedRows)
                    assert.equal(result.panes, result.expectedPanes)
                    assert.ok(Math.abs(result.actual - result.expected) < 1e-8)
                    await checkSma(page)
                })

                await t.test('restores JSON chart state, drawings, scales, and indicators while retaining live data', async () => {
                    const result = await page.evaluate(async indexBased => {
                        const chart = window.chart
                        const original = await chart.exportState({ includeData: true })
                        window.savedStateForFreshChart = original
                        try {
                            const indicatorId = chart.data.panes[0].scripts[0].uuid
                            const ids = await chart.batch(batch => {
                                batch.updateIndicator(0, indicatorId, { props: { length: 3 } })
                                const line = batch.addOverlay(0, { type: 'LineTool', data: [] })
                                const pane = batch.addPane({ settings: { height: 2 } })
                                batch.addIndicator(pane, { type: 'SMA', props: { length: 7 } })
                                return { line, pane }
                            })
                            const rows = chart.hub.mainOv.data
                            const drawing = { uuid: 'saved-line', type: 'segment', p1: [rows[10][0], 110], p2: [rows[20][0], 120] }
                            chart.data.panes[0].overlays.find(overlay => overlay.uuid === ids.line).dataExt = { lines: [drawing] }
                            chart.range = indexBased ? [10, 30] : [rows[10][0], rows[30][0]]
                            chart.events.emit('sidebar-transform', { gridId: 0, scaleId: 'A', auto: false, range: [300, 50] })
                            chart.hub.legendCollapsed = true
                            const saved = JSON.parse(JSON.stringify(await chart.exportState()))
                            saved.appearance.colors.back = '#101827'
                            saved.appearance.timezone = 1
                            saved.appearance.showLogo = true
                            const range = [...saved.range]
                            const uuidList = saved.panes.map(pane => pane.uuid)
                            const hasData = saved.panes.some(pane => pane.overlays.some(overlay => 'data' in overlay))
                            await chart.removePane(ids.pane)
                            await chart.removeOverlay(0, ids.line)
                            await chart.updateIndicator(0, indicatorId, { props: { length: 19 } })
                            const last = rows.at(-1)
                            await chart.updateCandle([last[0] + 60000, 200, 210, 190, 205, 500])
                            const source = chart.hub.mainOv.data
                            const restored = chart.importState(saved)
                            saved.panes[0].scripts[0].props.length = 777
                            saved.panes[0].overlays.find(overlay => overlay.uuid === ids.line).dataExt.lines.length = 0
                            await restored
                            const state = await chart.exportState()
                            const firstIndicator = chart.data.panes[0].overlays.find(overlay => overlay.prod === indicatorId)
                            return { hasData, range, actualRange: state.range, uuidList,
                                actualUuids: state.panes.map(pane => pane.uuid),
                                retainedData: chart.hub.mainOv.data === source, sourceLength: source.length,
                                actualLength: chart.hub.mainOv.data.length,
                                drawing: state.panes[0].overlays.find(overlay => overlay.uuid === ids.line).dataExt.lines,
                                expectedDrawing: drawing,
                                transform: chart.meta.getYtransform(0, 'A'),
                                color: chart.colors.back, timezone: chart.timezone, showLogo: chart.showLogo,
                                collapsed: chart.hub.legendCollapsed,
                                length: state.panes[0].scripts[0].props.length,
                                sma: firstIndicator.data.at(-1)[1],
                                expectedSma: source.slice(-3).reduce((sum, row) => sum + row[4], 0) / 3 }
                        } finally { await chart.importState(original) }
                    }, indexBased)
                    assert.equal(result.hasData, false)
                    assert.deepEqual(result.actualRange, result.range)
                    assert.deepEqual(result.actualUuids, result.uuidList)
                    assert.equal(result.retainedData, true)
                    assert.equal(result.actualLength, result.sourceLength)
                    assert.deepEqual(result.drawing, [result.expectedDrawing])
                    assert.equal(result.transform.auto, false)
                    assert.deepEqual(result.transform.range, [300, 50])
                    assert.equal(result.color, '#101827')
                    assert.equal(result.timezone, 1)
                    assert.equal(result.showLogo, true)
                    assert.equal(result.collapsed, true)
                    assert.equal(result.length, 3)
                    assert.ok(Math.abs(result.sma - result.expectedSma) < 1e-8)
                    await checkSma(page)
                })

                await t.test('rejects invalid or unavailable saved types without changing the chart', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const before = chart.data
                        const state = await chart.exportState()
                        const unknownIndicator = structuredClone(state)
                        unknownIndicator.panes[0].scripts[0].type = 'MissingIndicator'
                        const unknownOverlay = structuredClone(state)
                        unknownOverlay.panes[0].overlays[0].type = 'MissingOverlay'
                        const outcomes = await Promise.allSettled([
                            chart.importState({ ...state, version: 2 }),
                            chart.importState(unknownIndicator), chart.importState(unknownOverlay)
                        ])
                        return { errors: outcomes.map(outcome => outcome.reason?.message), unchanged: chart.data === before }
                    })
                    assert.equal(result.unchanged, true)
                    assert.match(result.errors[0], /version/)
                    assert.match(result.errors[1], /Unknown indicator/)
                    assert.match(result.errors[2], /Unknown overlay/)
                })

                await t.test('prepends history without moving visible candles and recalculates indicator warmup', async () => {
                    const result = await page.evaluate(async indexBased => {
                        const chart = window.chart
                        const original = chart.hub.mainOv.data.slice()
                        const rows = window.sampleRows(80)
                        await chart.setSeries(rows.slice(5))
                        chart.range = indexBased ? [3, 23] : [rows[8][0], rows[28][0]]
                        await new Promise(requestAnimationFrame)
                        const before = [...chart.range]
                        const x = chart.layout.main.ti2x(rows[15][0], 10)
                        const source = chart.hub.mainOv.data
                        const added = await chart.prependSeries(rows.slice(0, 8))
                        const actualRange = [...chart.range]
                        const actualX = chart.layout.main.ti2x(rows[15][0], 15)
                        const earlySma = window.indicator().data.find(row => row[0] === rows[5][0])?.[1]
                        const expectedSma = rows.slice(1, 6).reduce((sum, row) => sum + row[4], 0) / 5
                        const sharedSource = chart.hub.mainOv.data === source
                        const length = source.length
                        const duplicateAdded = await chart.prependSeries(rows.slice(0, 8))
                        await chart.setSeries(original)
                        return { added, actualRange, expectedRange: indexBased ? before.map(x => x + 5) : before,
                            x, actualX, earlySma, expectedSma, sharedSource, length, duplicateAdded }
                    }, indexBased)
                    assert.equal(result.added, 5)
                    assert.deepEqual(result.actualRange, result.expectedRange)
                    assert.equal(result.actualX, result.x)
                    assert.equal(result.sharedSource, true)
                    assert.equal(result.length, 80)
                    assert.equal(result.duplicateAdded, 0)
                    assert.ok(Math.abs(result.earlySma - result.expectedSma) < 1e-8, JSON.stringify(result))
                    await checkSma(page)
                })

                await t.test('loads history at the left edge and stops when the loader is exhausted', async () => {
                    const result = await page.evaluate(async indexBased => {
                        const chart = window.chart
                        const original = chart.hub.mainOv.data.slice()
                        chart.range = indexBased ? [10, 30] : [original[10][0], original[30][0]]
                        let calls = 0
                        let before
                        const loaded = new Promise(resolve => chart.events.on('test:$history-loaded', resolve))
                        const disconnect = chart.setHistoryLoader(async request => {
                            calls++
                            before = request.before
                            return { rows: window.sampleRows(5, request.before - 5 * 60000), hasMore: false }
                        }, { threshold: 0 })
                        try {
                            chart.range = indexBased ? [0, 20] : [original[0][0], original[20][0]]
                            const event = await loaded
                            const extra = await chart.loadHistory()
                            return { calls, before, expectedBefore: original[0][0], event, extra,
                                length: chart.hub.mainOv.data.length }
                        } finally {
                            disconnect()
                            chart.events.off('test')
                            await chart.setSeries(original)
                        }
                    }, indexBased)
                    assert.equal(result.calls, 1)
                    assert.equal(result.before, result.expectedBefore)
                    assert.deepEqual(result.event, { before: result.expectedBefore, added: 5, hasMore: false })
                    assert.equal(result.extra, 0)
                    assert.equal(result.length, 85)
                    await checkSma(page)
                })

                await t.test('switches index mode and filters the visible candles in both directions', async () => {
                    const result = await page.evaluate(async initialMode => {
                        const chart = window.chart
                        // Early timestamps keep a broken time-mode grid extension bounded.
                        const rows = window.sampleRows(80, 60000)
                        await chart.setSeries(rows)
                        const snapshots = []
                        for (const mode of [!initialMode, initialMode]) {
                            chart.indexBased = mode
                            await new Promise(resolve => setTimeout(resolve, 0))
                            await chart.comp.getChart().whenReady()
                            const defaultRange = [...chart.range]
                            chart.range = mode ? [10, 30] : [rows[10][0], rows[30][0]]
                            snapshots.push({
                                mode,
                                layoutMode: chart.layout.indexBased,
                                defaultRange,
                                visible: chart.hub.mainOv.dataSubset.map(row => row[0])
                            })
                        }
                        await chart.setSeries(window.sampleRows())
                        return { snapshots, expected: rows.slice(9, 32).map(row => row[0]) }
                    }, indexBased)
                    for (const snapshot of result.snapshots) {
                        assert.equal(snapshot.layoutMode, snapshot.mode)
                        assert.deepEqual(snapshot.visible, result.expected)
                        assert.ok(snapshot.defaultRange[0] >= (snapshot.mode ? 0 : 60000))
                        assert.ok(snapshot.defaultRange[0] < (snapshot.mode ? 79 : 4800000))
                        assert.ok(snapshot.defaultRange[1] > (snapshot.mode ? 79 : 4800000))
                        assert.ok(snapshot.defaultRange[1] < (snapshot.mode ? 100 : 6000000))
                    }
                    await waitForChart(page)
                    await checkSma(page)
                })

                await t.test('serializes a burst of copied candle updates', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const last = chart.hub.mainOv.data.at(-1)
                        const first = [last[0], 210, 215, 205, 212, 1]
                        const second = [last[0] + 60000, 220, 225, 215, 222, 2]
                        const third = [last[0] + 120000, 230, 235, 225, 232, 3]
                        const calls = [
                            chart.updateCandle(first),
                            chart.updateCandle(second),
                            chart.updateCandle(third)
                        ]
                        first[4] = -1
                        second[4] = -2
                        third[4] = -3
                        await Promise.all(calls)
                        return {
                            last: chart.hub.mainOv.data.at(-1),
                            previous: chart.hub.mainOv.data.at(-2),
                            length: chart.hub.mainOv.data.length
                        }
                    })
                    assert.equal(result.last[4], 232)
                    assert.equal(result.previous[4], 222)
                    assert.equal(result.length, 82)
                    await checkSma(page)
                })

                await t.test('reuses visible subsets during a burst of current-candle updates', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const main = chart.hub.mainOv
                        const indicator = window.indicator()
                        const mainSubset = main.dataSubset
                        const indicatorSubset = indicator.dataSubset
                        const last = main.data.at(-1)
                        await Promise.all(Array.from({ length: 20 }, (_, i) =>
                            chart.updateCandle([
                                last[0], last[1], Math.max(last[2], last[4] + i),
                                last[3], last[4] + i, last[5]
                            ])
                        ))
                        return {
                            mainReused: main.dataSubset === mainSubset,
                            indicatorReused: indicator.dataSubset === indicatorSubset,
                            mainLast: main.dataSubset.at(-1),
                            expectedMain: main.data.at(-1),
                            indicatorLast: indicator.dataSubset.at(-1),
                            expectedIndicator: indicator.data.at(-1)
                        }
                    })
                    assert.equal(result.mainReused, true)
                    assert.equal(result.indicatorReused, true)
                    assert.deepEqual(result.mainLast, result.expectedMain)
                    assert.deepEqual(result.indicatorLast, result.expectedIndicator)
                    await checkSma(page)
                })

                await t.test('refreshes replacement data after a remount during readiness', async () => {
                    const original = await page.evaluate(() => ({
                        rows: window.chart.hub.mainOv.data.map(row => [...row]),
                        colors: window.chart.colors
                    }))
                    try {
                        const result = await page.evaluate(async () => {
                            const chart = window.chart
                            const oldController = chart.comp.getChart()
                            const oldReady = oldController.whenReady
                            let release
                            let entered
                            const gate = new Promise(resolve => { release = resolve })
                            const waiting = new Promise(resolve => { entered = resolve })
                            oldController.whenReady = async () => {
                                entered()
                                await gate
                                await oldReady()
                            }
                            const rows = window.sampleRows(20, 1704153600000)
                            const pending = chart.setSeries(rows)
                            try {
                                await waiting
                                chart.colors = { ...chart.colors, grid: '#334455' }
                                await new Promise(resolve => setTimeout(resolve, 0))
                                await chart.comp.getChart().whenReady()
                                release()
                                await pending
                                return {
                                    data: chart.hub.mainOv.data,
                                    visible: chart.hub.mainOv.dataSubset,
                                    indicatorLength: window.indicator().data.length,
                                    actual: window.indicator().data.at(-1)[1],
                                    expected: rows.slice(-5).reduce((sum, row) => sum + row[4], 0) / 5,
                                    expectedRows: rows
                                }
                            } finally {
                                release()
                                await pending
                            }
                        })
                        assert.deepEqual(result.data, result.expectedRows)
                        assert.deepEqual(result.visible, result.expectedRows)
                        assert.equal(result.indicatorLength, 20)
                        assert.ok(Math.abs(result.actual - result.expected) < 1e-8)
                        await page.waitForFunction(() => window.hasCandlePixels())
                    } finally {
                        await page.evaluate(async original => {
                            window.chart.colors = original.colors
                            await window.chart.setSeries(original.rows)
                        }, original)
                    }
                })

                await t.test('refreshes pane and overlay presentation without worker recalculation', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const paneId = await chart.addPane({
                            settings: { height: 0.4 },
                            overlays: [{
                                type: 'Splines', name: 'Original presentation',
                                data: chart.hub.mainOv.data.map(row => [row[0], row[4]]),
                                props: { colors: ['#ff00ff'] }
                            }]
                        })
                        const pane = chart.hub.panes().find(pane => pane.uuid === paneId)
                        const overlay = pane.overlays[0]
                        const indicator = window.indicator()
                        const indicatorRows = indicator.data
                        const beforeHeight = chart.layout.grids[pane.id].height
                        const range = [...chart.range]
                        const calls = []
                        const originalExec = chart.ww.exec
                        chart.ww.exec = function (type, data) {
                            calls.push(type)
                            return originalExec.call(this, type, data)
                        }
                        try {
                            await chart.updateOverlay(paneId, overlay.uuid, {
                                name: 'Updated presentation', props: { colors: ['#1122ff'], lineWidth: 3 },
                                settings: { scale: 'B', precision: 3 }
                            })
                            await chart.updatePane(paneId, { settings: { height: 0.8 } })
                            chart.cursor = {
                                x: chart.layout.main.width / 2, y: 30, gridId: 0, visible: true
                            }
                            await new Promise(resolve => requestAnimationFrame(() =>
                                requestAnimationFrame(resolve)
                            ))
                            const line = [...document.querySelectorAll('.nvjs-legend-line')]
                                .find(node => node.querySelector('.nvjs-ll-name')?.textContent.trim() === 'Updated presentation')
                            const snapshot = {
                                calls: [...calls], range, afterRange: [...chart.range],
                                indicatorReused: indicator.data === indicatorRows,
                                beforeHeight, afterHeight: chart.layout.grids[pane.id].height,
                                legendColor: line?.querySelector('.nvjs-ll-value')?.style.color,
                                scale: chart.layout.grids[pane.id].scales.B?.scaleSpecs.ovIdxs
                            }
                            await chart.updateOverlay(paneId, overlay.uuid, { settings: { display: false } })
                            await new Promise(resolve => requestAnimationFrame(() =>
                                requestAnimationFrame(resolve)
                            ))
                            const hiddenLine = [...document.querySelectorAll('.nvjs-legend-line')]
                                .find(node => node.querySelector('.nvjs-ll-name')?.textContent.trim() === 'Updated presentation')
                            snapshot.hidden = !!hiddenLine?.querySelector('.nvjs-eye')
                            snapshot.hiddenCalls = [...calls]
                            return snapshot
                        } finally {
                            chart.ww.exec = originalExec
                            await chart.removePane(paneId)
                        }
                    })
                    assert.deepEqual(result.calls, [])
                    assert.deepEqual(result.hiddenCalls, [])
                    assert.equal(result.indicatorReused, true)
                    assert.deepEqual(result.afterRange, result.range)
                    assert.ok(result.afterHeight > result.beforeHeight)
                    assert.equal(result.legendColor, 'rgb(17, 34, 255)')
                    assert.deepEqual(result.scale, [0])
                    assert.equal(result.hidden, true)
                    await checkSma(page)
                })

                await t.test('rejects invalid and stale rows without changing data', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const before = JSON.stringify(chart.hub.mainOv.data)
                        const last = chart.hub.mainOv.data.at(-1)
                        const invalid = await Promise.allSettled([
                            chart.setSeries([last, last]),
                            chart.updateCandle([last[0] + 60000, 1, NaN, 1, 1]),
                            chart.updateCandle([last[0] - 60000, 1, 2, 0, 1])
                        ])
                        const afterInvalid = JSON.stringify(chart.hub.mainOv.data)
                        await chart.updateCandle([last[0] + 60000, 240, 245, 235, 242])
                        return {
                            outcomes: invalid.map(x => x.status),
                            before,
                            afterInvalid,
                            last: chart.hub.mainOv.data.at(-1)
                        }
                    })
                    assert.deepEqual(result.outcomes, ['rejected', 'rejected', 'rejected'])
                    assert.equal(result.afterInvalid, result.before)
                    assert.equal(result.last[4], 242)
                    await checkSma(page)
                })

                await t.test('clears the series and bootstraps from live candles', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        await chart.setSeries([])
                        const cleared = {
                            candles: chart.hub.mainOv.data.length,
                            indicator: window.indicator()?.data.length ?? 0
                        }
                        const start = 1704240000000
                        for (const row of window.sampleRows(5, start)) {
                            await chart.updateCandle(row)
                        }
                        return {
                            cleared,
                            candles: chart.hub.mainOv.data.length,
                            first: chart.hub.mainOv.data[0][0]
                        }
                    })
                    assert.deepEqual(result.cleared, { candles: 0, indicator: 0 })
                    assert.equal(result.candles, 5)
                    assert.equal(result.first, 1704240000000)
                    await checkSma(page)
                    await page.waitForFunction(() => window.hasCandlePixels())
                })

                await t.test(
                    'shows a single index-based candle before a timeframe can be inferred',
                    async () => {
                        const first = await page.evaluate(async () => {
                            await window.chart.setSeries(window.sampleRows(1))
                            return {
                                range: [...window.chart.range],
                                visibleRows: window.chart.hub.mainOv.dataSubset.length
                            }
                        })
                        if (indexBased) {
                            assert.equal(first.range.length, 2)
                            assert.ok(first.range.every(Number.isFinite))
                            assert.equal(first.visibleRows, 1)
                            await page.waitForFunction(() => window.hasCandlePixels())
                        } else {
                            // Time-based charts need either two timestamps or an explicit timeframe.
                            assert.deepEqual(first.range, [])
                        }
                        await page.evaluate(async () => {
                            await window.chart.updateCandle(window.sampleRows(2)[1])
                        })
                        assert.equal(
                            await page.evaluate(() => window.chart.hub.mainOv.dataSubset.length),
                            2
                        )
                        await page.waitForFunction(() => window.hasCandlePixels())
                    }
                )

                await t.test(
                    'replaces long history and changes the inferred timeframe',
                    async () => {
                        const result = await page.evaluate(async () => {
                            const chart = window.chart
                            await chart.setSeries(window.sampleRows(6001))
                            const longSeries = {
                                length: chart.hub.mainOv.data.length,
                                indicatorLength: window.indicator().data.length,
                                actual: window.indicator().data.at(-1)[1],
                                expected: window.expectedSma()
                            }
                            const rows = window
                                .sampleRows(37, 1704500000000)
                                .map((row, i) => [1704500000000 + i * 300000, ...row.slice(1)])
                            await chart.setSeries(rows)
                            const last = [...rows.at(-1)]
                            last[2] += 20
                            last[4] += 20
                            await chart.updateCandle(last)
                            return {
                                longSeries,
                                length: chart.hub.mainOv.data.length,
                                indicatorLength: window.indicator().data.length,
                                timeframe: chart.scan.tf,
                                mainTimestamp: chart.hub.mainOv.data.at(-1)[0],
                                indicatorTimestamp: window.indicator().data.at(-1)[0]
                            }
                        })
                        assert.equal(result.longSeries.length, 6001)
                        assert.equal(result.longSeries.indicatorLength, 6001)
                        assert.ok(
                            Math.abs(result.longSeries.actual - result.longSeries.expected) < 1e-8
                        )
                        assert.equal(result.length, 37)
                        assert.equal(result.indicatorLength, 37)
                        assert.equal(result.timeframe, 300000)
                        assert.equal(result.mainTimestamp, result.indicatorTimestamp)
                        await checkSma(page)
                        await page.waitForFunction(() => window.hasCandlePixels())
                    }
                )

                await t.test('edits SMA length and applies it to the next candle', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const pane = chart.hub.panes()[0]
                        const script = pane.scripts[0]
                        const range = [...chart.range]
                        const originalProps = { ...script.props }
                        try {
                            await chart.updateIndicator(pane.uuid, script.uuid, {
                                props: { length: 3 }
                            })
                            const changed = pane.overlays.find(ov => ov.prod === script.uuid)
                            const closes = chart.hub.mainOv.data.slice(-3).map(row => row[4])
                            const expected = closes.reduce((sum, close) => sum + close, 0) / 3
                            const afterEdit = {
                                value: changed.data.at(-1)[1], expected,
                                prod: changed.prod,
                                length: script.props.length,
                                range: [...chart.range]
                            }
                            const last = [...chart.hub.mainOv.data.at(-1)]
                            last[4] += 12
                            last[2] = Math.max(last[2], last[4])
                            await chart.updateCandle(last)
                            const live = pane.overlays.find(ov => ov.prod === script.uuid)
                            const liveCloses = chart.hub.mainOv.data.slice(-3).map(row => row[4])
                            return {
                                range, afterEdit,
                                liveValue: live.data.at(-1)[1],
                                liveExpected: liveCloses.reduce((sum, close) => sum + close, 0) / 3
                            }
                        } finally {
                            await chart.updateIndicator(pane.uuid, script.uuid, {
                                props: originalProps
                            })
                        }
                    })
                    assert.equal(result.afterEdit.prod.length > 0, true)
                    assert.equal(result.afterEdit.length, 3)
                    assert.deepEqual(result.afterEdit.range, result.range)
                    assert.ok(Math.abs(result.afterEdit.value - result.afterEdit.expected) < 1e-8)
                    assert.ok(Math.abs(result.liveValue - result.liveExpected) < 1e-8)
                    await checkSma(page)
                })

                await t.test('adds RSI to a pane and removes its generated output', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const range = [...chart.range]
                        const paneId = await chart.addPane()
                        try {
                            const unknown = await chart.addIndicator(paneId, {
                                type: 'MissingIndicator'
                            }).then(() => 'accepted', error => error.name)
                            const scriptId = await chart.addIndicator(paneId, {
                                type: 'RSI', props: { length: 7 }
                            })
                            const pane = chart.hub.panes().find(item => item.uuid === paneId)
                            const output = pane.overlays.find(ov => ov.prod === scriptId)
                            const added = {
                                unknown, scriptId, scriptType: pane.scripts[0].type,
                                outputType: output?.type, outputProd: output?.prod,
                                outputRows: output?.data.length,
                                paneCount: chart.hub.panes().length,
                                range: [...chart.range]
                            }
                            await chart.removeIndicator(paneId, 0)
                            return {
                                added,
                                remainingScripts: pane.scripts.length,
                                remainingOutputs: pane.overlays.filter(ov => ov.prod === scriptId).length,
                                rangeAfterRemove: [...chart.range],
                                smaRows: window.indicator().data.length,
                                range
                            }
                        } finally {
                            await chart.removePane(paneId)
                        }
                    })
                    assert.equal(result.added.unknown, 'RangeError')
                    assert.equal(result.added.scriptType, 'RSI')
                    assert.equal(result.added.outputType, 'Range')
                    assert.equal(result.added.outputProd, result.added.scriptId)
                    assert.equal(result.added.outputRows, 37)
                    assert.equal(result.added.paneCount, 2)
                    assert.equal(result.remainingScripts, 0)
                    assert.equal(result.remainingOutputs, 0)
                    assert.equal(result.smaRows, 37)
                    assert.deepEqual(result.added.range, result.range)
                    assert.deepEqual(result.rangeAfterRemove, result.range)
                    await checkSma(page)
                })

                await t.test('keeps the other SMA when two generate Spline overlays', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const pane = chart.hub.panes()[0]
                        const originalId = pane.scripts[0].uuid
                        const originalRows = chart.hub.mainOv.data.map(row => [...row])
                        const firstId = await chart.addIndicator(pane.uuid, {
                            type: 'SMA', props: { length: 3 }
                        })
                        const secondId = await chart.addIndicator(pane.uuid, {
                            type: 'SMA', props: { length: 7 }
                        })
                        try {
                            const before = pane.overlays.filter(ov => ov.type === 'Spline' && ov.prod)
                                .map(ov => ov.prod)
                            await chart.removeIndicator(pane.uuid, firstId)
                            const after = pane.overlays.filter(ov => ov.type === 'Spline' && ov.prod)
                                .map(ov => ov.prod)
                            const last = chart.hub.mainOv.data.at(-1)
                            await chart.updateCandle([
                                last[0] + 300000, 260, 270, 250, 265, 10
                            ])
                            const remaining = pane.overlays.find(ov => ov.prod === secondId)
                            const closes = chart.hub.mainOv.data.slice(-7).map(row => row[4])
                            return {
                                originalId, firstId, secondId, before, after,
                                liveValue: remaining.data.at(-1)[1],
                                liveExpected: closes.reduce((sum, close) => sum + close, 0) / 7,
                                liveTimestamp: remaining.data.at(-1)[0],
                                candleTimestamp: chart.hub.mainOv.data.at(-1)[0]
                            }
                        } finally {
                            await chart.removeIndicator(pane.uuid, secondId)
                            await chart.setSeries(originalRows, { resetRange: false })
                        }
                    })
                    assert.deepEqual(new Set(result.before), new Set([
                        result.originalId, result.firstId, result.secondId
                    ]))
                    assert.deepEqual(new Set(result.after), new Set([
                        result.originalId, result.secondId
                    ]))
                    assert.ok(Math.abs(result.liveValue - result.liveExpected) < 1e-8)
                    assert.equal(result.liveTimestamp, result.candleTimestamp)
                    await checkSma(page)
                })

                await t.test('streams Spline points without changing candle or SMA data', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const paneId = chart.hub.panes()[0].uuid
                        const range = [...chart.range]
                        const last = chart.hub.mainOv.data.at(-1)
                        const overlayId = await chart.addOverlay(paneId, {
                            type: 'Spline', data: [[last[0], 10]]
                        })
                        const emptyId = await chart.addOverlay(paneId, {
                            type: 'Spline', data: []
                        })
                        try {
                            const smaData = window.indicator().data
                            const smaLast = [...smaData.at(-1)]
                            const pane = chart.hub.panes()[0]
                            const overlay = pane.overlays.find(ov => ov.uuid === overlayId)
                            const data = overlay.data
                            const replacement = [last[0], 20, { note: { value: 1 } }]
                            await chart.updateOverlayPoint(paneId, overlayId, replacement)
                            replacement[2].note.value = 99
                            const replaced = structuredClone(overlay.data.at(-1))
                            const point = [last[0] + 300000, 30, { note: { value: 2 } }]
                            await chart.updateOverlayPoint(paneId, overlayId, point)
                            point[2].note.value = 99
                            const appended = structuredClone(overlay.data.at(-1))
                            const beforeStale = JSON.stringify(overlay.data)
                            const stale = await chart.updateOverlayPoint(paneId, overlayId, [
                                last[0], 99
                            ]).then(() => 'accepted', error => error.name)
                            const afterStale = JSON.stringify(overlay.data)
                            await chart.updateOverlayPoint(paneId, emptyId, [last[0], 5])
                            const empty = pane.overlays.find(ov => ov.uuid === emptyId)
                            return {
                                replaced, appended, stale, beforeStale, afterStale,
                                dataLength: overlay.data.length,
                                sameData: overlay.data === data,
                                indexOffset: overlay.indexOffset,
                                expectedOffset: chart.hub.mainOv.data.length - 1,
                                emptyData: structuredClone(empty.data),
                                range: [...chart.range], previousRange: range,
                                sameSmaData: window.indicator().data === smaData,
                                smaLast: [...window.indicator().data.at(-1)],
                                previousSmaLast: smaLast
                            }
                        } finally {
                            await chart.removeOverlay(paneId, overlayId)
                            await chart.removeOverlay(paneId, emptyId)
                        }
                    })
                    assert.deepEqual(result.replaced, [result.replaced[0], 20, {
                        note: { value: 1 }
                    }])
                    assert.deepEqual(result.appended, [result.appended[0], 30, {
                        note: { value: 2 }
                    }])
                    assert.equal(result.dataLength, 2)
                    assert.equal(result.sameData, true)
                    if (indexBased) assert.equal(result.indexOffset, result.expectedOffset)
                    assert.equal(result.stale, 'RangeError')
                    assert.equal(result.afterStale, result.beforeStale)
                    assert.equal(result.emptyData.length, 1)
                    assert.equal(result.emptyData[0][1], 5)
                    assert.deepEqual(result.range, result.previousRange)
                    assert.equal(result.sameSmaData, true)
                    assert.deepEqual(result.smaLast, result.previousSmaLast)
                    await checkSma(page)
                })

                await t.test('adds and edits panes and overlays by stable UUID', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const beforeRange = [...chart.range]
                        const rows = chart.hub.mainOv.data
                        const paneInput = {
                            settings: { height: 0.3, tag: 'first' },
                            overlays: [{
                                type: 'Spline',
                                name: 'First series',
                                data: rows.map(row => [row[0], row[4]])
                            }]
                        }
                        const firstPaneId = await chart.addPane(paneInput)
                        const secondPaneId = await chart.addPane({
                            settings: { height: 0.4, tag: 'second' },
                            overlays: [{
                                type: 'Spline',
                                name: 'Second series',
                                data: rows.map(row => [row[0], row[4] + 5])
                            }]
                        })
                        const secondOverlayId = chart.hub.panes()[2].overlays[0].uuid
                        const input = {
                            type: 'Histogram',
                            name: 'Added histogram',
                            data: rows.map((row, i) => [row[0], i + 1]),
                            props: { barWidth: 4 },
                            settings: { scale: 'B' }
                        }
                        const pending = chart.addOverlay(secondPaneId, input)
                        input.data[0][1] = -1000
                        input.props.barWidth = 99
                        const addedOverlayId = await pending
                        await chart.removePane(firstPaneId)
                        await chart.updatePane(secondPaneId, {
                            settings: { height: 0.5 }
                        })
                        await chart.updateOverlay(secondPaneId, addedOverlayId, {
                            name: 'Updated histogram',
                            data: rows.map((row, i) => [row[0], i + 2]),
                            props: { lineWidth: 3 },
                            settings: { display: false }
                        })
                        const pane = chart.hub.panes()[1]
                        const updated = pane.overlays.find(ov => ov.uuid === addedOverlayId)
                        const workerId = chart.hub.panes()[0].overlays.find(ov => ov.prod)?.uuid
                        const workerEdit = await chart.removeOverlay(0, workerId).then(
                            () => 'accepted', error => error.name
                        )
                        const snapshot = {
                            beforeRange,
                            afterRange: [...chart.range],
                            paneId: pane.uuid,
                            paneIndex: pane.id,
                            layoutGrids: chart.layout.grids.length,
                            paneSettings: pane.settings,
                            retainedOverlayId: pane.overlays[0].uuid,
                            addedOverlayId: updated.uuid,
                            addedFirstValue: updated.data[0][1],
                            props: updated.props,
                            settings: updated.settings,
                            name: updated.name,
                            workerEdit
                        }
                        await new Promise(resolve => requestAnimationFrame(() =>
                            requestAnimationFrame(resolve)
                        ))
                        snapshot.renderedPanes = document.querySelectorAll('.nvjs-pane').length
                        snapshot.legendNames = [...document.querySelectorAll('.nvjs-ll-name')]
                            .map(node => node.textContent.trim())
                        await chart.removeOverlay(1, 0)
                        snapshot.remainingOverlayId = chart.hub.panes()[1].overlays[0].uuid
                        await chart.removePane(secondPaneId)
                        snapshot.finalPaneCount = chart.hub.panes().length
                        return snapshot
                    })
                    assert.deepEqual(result.afterRange, result.beforeRange)
                    assert.equal(result.paneIndex, 1)
                    assert.equal(result.paneId.length > 0, true)
                    assert.equal(result.layoutGrids, 2)
                    assert.equal(result.renderedPanes, 2)
                    assert.ok(result.legendNames.includes('Updated histogram'))
                    assert.equal(result.paneSettings.tag, 'second')
                    assert.equal(result.paneSettings.height, 0.5)
                    assert.equal(result.addedFirstValue, 2)
                    assert.equal(result.props.barWidth, 4)
                    assert.equal(result.props.lineWidth, 3)
                    assert.equal(result.settings.scale, 'B')
                    assert.equal(result.settings.display, false)
                    assert.equal(result.name, 'Updated histogram')
                    assert.equal(result.workerEdit, 'TypeError')
                    assert.equal(result.remainingOverlayId, result.addedOverlayId)
                    assert.notEqual(result.retainedOverlayId, result.addedOverlayId)
                    assert.equal(result.finalPaneCount, 1)
                    await checkSma(page)
                    await page.waitForFunction(() =>
                        document.querySelectorAll('.nvjs-pane').length === 1 &&
                        window.hasCandlePixels()
                    )
                })

                await t.test('moves the main source between existing panes', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const originalId = chart.hub.mainOv.uuid
                        const paneId = await chart.addPane({ overlays: [{
                            type: 'Candles', name: 'New source',
                            data: chart.hub.mainOv.data.map(row => [...row])
                        }] })
                        await chart.updateOverlay(paneId, 0, { main: true })
                        chart.hub.legendCollapsed = true
                        chart.events.emit('update-legend')
                        await new Promise(resolve => requestAnimationFrame(() =>
                            requestAnimationFrame(resolve)
                        ))
                        const snapshot = {
                            mainPane: chart.hub.mainPaneId,
                            legendNames: [...document.querySelectorAll('.nvjs-ll-name')]
                                .map(node => node.textContent.trim())
                        }
                        await chart.updateOverlay(0, originalId, { main: true })
                        await chart.removePane(paneId)
                        chart.hub.legendCollapsed = false
                        chart.events.emit('update-legend')
                        return snapshot
                    })
                    assert.equal(result.mainPane, 1)
                    assert.deepEqual(result.legendNames, ['New source'])
                    await checkSma(page)
                })

                await t.test('promotes a remaining candle overlay and restores an empty chart', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const originalId = chart.hub.mainOv.uuid
                        const rows = chart.hub.mainOv.data.map(row => [...row])
                        const replacementId = await chart.addOverlay(0, {
                            type: 'Candles', name: 'Replacement candles', data: rows
                        })
                        await chart.removeOverlay(0, originalId)
                        const promoted = {
                            uuid: chart.hub.mainOv.uuid,
                            main: chart.hub.mainOv.main,
                            workerRows: window.indicator()?.data.length
                        }
                        await chart.removeOverlay(0, replacementId)
                        const empty = {
                            main: chart.hub.mainOv,
                            overlays: chart.hub.allOverlays().length,
                            layoutMain: Boolean(chart.layout?.main)
                        }
                        await chart.setSeries(rows)
                        const restored = {
                            candles: chart.hub.mainOv.data.length,
                            indicatorRows: window.indicator()?.data.length
                        }
                        await chart.removePane(0)
                        const noPanes = chart.hub.panes().length
                        const paneId = await chart.addPane({
                            overlays: [{ type: 'Candles', main: true, data: rows }]
                        })
                        return {
                            replacementId, promoted, empty, restored, noPanes,
                            paneId, finalMain: chart.hub.mainOv.uuid,
                            finalRows: chart.hub.mainOv.data.length
                        }
                    })
                    assert.equal(result.promoted.uuid, result.replacementId)
                    assert.equal(result.promoted.main, true)
                    assert.equal(result.promoted.workerRows, 37)
                    assert.deepEqual(result.empty, {
                        main: null, overlays: 0, layoutMain: false
                    })
                    assert.deepEqual(result.restored, { candles: 37, indicatorRows: 37 })
                    assert.equal(result.noPanes, 0)
                    assert.ok(result.paneId)
                    assert.ok(result.finalMain)
                    assert.equal(result.finalRows, 37)
                    await page.waitForFunction(() =>
                        document.querySelectorAll('.nvjs-pane').length === 1 &&
                        window.hasCandlePixels()
                    )
                })

                await t.test(
                    'resizes through ResizeObserver and preserves the right edge',
                    async () => {
                        const right = await page.evaluate(() => window.chart.range[1])
                        await page.evaluate(() => {
                            const root = document.getElementById('chart')
                            root.style.width = '640px'
                            root.style.height = '360px'
                        })
                        await page.waitForFunction(() => {
                            const chart = document.querySelector('.night-vision')
                            return (
                                chart?.getBoundingClientRect().width === 640 &&
                                chart?.getBoundingClientRect().height === 360 &&
                                window.chart.layout?.botbar?.width === 640 &&
                                window.hasCandlePixels()
                            )
                        })
                        assert.equal(await page.evaluate(() => window.chart.range[1]), right)
                        assert.equal(workers.size, 1)
                    }
                )

                await t.test(
                    'destroys workers and DOM, then reuses the chart ID three times',
                    async () => {
                        for (let i = 0; i < 3; i++) {
                            const closed = [...workers].map(worker =>
                                once(worker, 'close', {
                                    signal: AbortSignal.timeout(15000)
                                })
                            )
                            await page.evaluate(() => window.chart.destroy())
                            await Promise.all(closed)
                            await page.waitForFunction(
                                () => document.querySelectorAll('#chart canvas').length === 0
                            )
                            assert.equal(workers.size, 0)
                            await page.evaluate(
                                indexBased => window.createChart(indexBased),
                                indexBased
                            )
                            await waitForChart(page)
                            assert.equal(workers.size, 1)
                            await checkSma(page)
                        }
                        const closed = [...workers].map(worker =>
                            once(worker, 'close', {
                                signal: AbortSignal.timeout(15000)
                            })
                        )
                        await page.evaluate(() => window.chart.destroy())
                        await Promise.all(closed)
                        await page.waitForFunction(
                            () => document.querySelectorAll('#chart canvas').length === 0
                        )
                        assert.equal(workers.size, 0)
                    }
                )

                await t.test('adds an indicator before candles and streams the main overlay', async () => {
                    await page.evaluate(indexBased => {
                        window.createChart(indexBased, { empty: true, noMain: true })
                    }, indexBased)
                    try {
                        const result = await page.evaluate(async () => {
                            const chart = window.chart
                            const paneId = chart.hub.panes()[0].uuid
                            const indicatorId = await chart.addIndicator(paneId, {
                                type: 'RSI', props: { length: 3 }
                            })
                            const beforeSource = {
                                main: chart.hub.mainOv,
                                scriptId: chart.hub.panes()[0].scripts[1].uuid
                            }
                            const candleId = await chart.addOverlay(paneId, {
                                type: 'Candles', main: true, data: []
                            })
                            const rows = window.sampleRows(5)
                            await chart.updateOverlayPoint(paneId, candleId, rows[0])
                            const afterFirst = chart.hub.mainOv.data.length
                            await chart.updateOverlayPoint(paneId, candleId, rows[1])
                            const afterSecond = chart.hub.mainOv.data.length
                            for (const row of rows.slice(2)) {
                                await chart.updateOverlayPoint(paneId, candleId, row)
                            }
                            const rsi = chart.hub.panes()[0].overlays.find(ov =>
                                ov.prod === indicatorId
                            )
                            return {
                                beforeSource, indicatorId, candleId,
                                afterFirst, afterSecond,
                                mainId: chart.hub.mainOv.uuid,
                                candles: chart.hub.mainOv.data.length,
                                smaRows: window.indicator().data.length,
                                rsiRows: rsi?.data.length,
                                rsiLast: rsi?.data.at(-1)?.[1],
                                smaLast: window.indicator().data.at(-1)?.[1],
                                expectedSma: window.expectedSma()
                            }
                        })
                        assert.equal(result.beforeSource.main, null)
                        assert.equal(result.beforeSource.scriptId, result.indicatorId)
                        assert.equal(result.mainId, result.candleId)
                        assert.equal(result.afterFirst, 1)
                        assert.equal(result.afterSecond, 2)
                        assert.equal(result.candles, 5)
                        assert.equal(result.smaRows, 5)
                        assert.equal(result.rsiRows, 5)
                        assert.ok(Number.isFinite(result.rsiLast))
                        assert.ok(Math.abs(result.smaLast - result.expectedSma) < 1e-8)
                    } finally {
                        const closed = [...workers].map(worker =>
                            once(worker, 'close', { signal: AbortSignal.timeout(15000) })
                        )
                        await page.evaluate(() => window.chart.destroy())
                        await Promise.all(closed)
                    }
                    assert.equal(workers.size, 0)
                })

                await t.test('imports a state with market data into an empty chart', async () => {
                    await page.evaluate(indexBased => window.createChart(!indexBased, { empty: true, noMain: true }), indexBased)
                    await page.evaluate(() => window.chart.importState(window.savedStateForFreshChart))
                    await waitForChart(page)
                    await checkSma(page)
                    const result = await page.evaluate(() => ({
                        rows: window.chart.hub.mainOv.data.length,
                        expectedRows: window.savedStateForFreshChart.panes[0].overlays[0].data.length,
                        pane: window.chart.data.panes[0].uuid,
                        expectedPane: window.savedStateForFreshChart.panes[0].uuid,
                        mode: window.chart.layout.indexBased, expectedMode: window.savedStateForFreshChart.indexBased
                    }))
                    assert.equal(result.rows, result.expectedRows)
                    assert.equal(result.pane, result.expectedPane)
                    assert.equal(result.mode, result.expectedMode)
                    const closed = [...workers].map(worker =>
                        once(worker, 'close', { signal: AbortSignal.timeout(15000) })
                    )
                    await page.evaluate(() => window.chart.destroy())
                    await Promise.all(closed)
                })

                await t.test('bootstraps an empty chart through the history loader', async () => {
                    await page.evaluate(indexBased => {
                        window.createChart(indexBased, { empty: true, noMain: true })
                        window.historyLoaded = new Promise(resolve => window.chart.events.on('test:$history-loaded', resolve))
                        window.chart.setHistoryLoader(async ({ before }) => {
                            if (before !== null) throw new Error('An empty chart must request the initial page')
                            return { rows: window.sampleRows(), hasMore: false }
                        })
                    }, indexBased)
                    const event = await page.evaluate(() => window.historyLoaded)
                    assert.deepEqual(event, { before: null, added: 80, hasMore: false })
                    await waitForChart(page)
                    await checkSma(page)
                    const closed = [...workers].map(worker =>
                        once(worker, 'close', { signal: AbortSignal.timeout(15000) })
                    )
                    await page.evaluate(() => window.chart.destroy())
                    await Promise.all(closed)
                    assert.equal(workers.size, 0)
                })

                await t.test('accepts a series immediately on an empty chart', async () => {
                    await page.evaluate(indexBased => {
                        window.createChart(indexBased, { empty: true, noMain: true })
                        const rows = window.sampleRows()
                        window.initialSeries = window.chart.setSeries(rows)
                        rows[0][4] = -1000
                    }, indexBased)
                    await page.evaluate(() => window.initialSeries)
                    await waitForChart(page)
                    const result = await page.evaluate(() => ({
                        type: window.chart.hub.mainOv.type,
                        candles: window.chart.hub.mainOv.data.length,
                        firstClose: window.chart.hub.mainOv.data[0][4]
                    }))
                    assert.deepEqual(result, { type: 'Candles', candles: 80, firstClose: 102 })
                    await checkSma(page)

                    const closed = [...workers].map(worker =>
                        once(worker, 'close', { signal: AbortSignal.timeout(15000) })
                    )
                    const outcomes = await page.evaluate(async () => {
                        const chart = window.chart
                        const pending = chart.setSeries(window.sampleRows())
                        chart.destroy()
                        const pendingError = await pending.then(
                            () => null,
                            error => error.name
                        )
                        const laterError = await chart.updateCandle([1, 1, 1, 1, 1]).then(
                            () => null,
                            error => error.name
                        )
                        return { pendingError, laterError }
                    })
                    await Promise.all(closed)
                    assert.deepEqual(outcomes, {
                        pendingError: 'AbortError',
                        laterError: 'AbortError'
                    })
                    assert.equal(workers.size, 0)
                })
            }
        )
    }
}

async function openChartPage(t, deviceScaleFactor = 1) {
    const page = await browser.newPage({ deviceScaleFactor })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
        if (message.text().includes('draw error')) errors.push(message.text())
    })
    t.after(async () => {
        await page.close()
        assert.deepEqual(errors, [])
    })
    await page.goto(origin)
    await page.waitForFunction(() => !!window.createChart)
    return page
}

test('reuses candle and indicator pixels only while the view is unchanged', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const draws = { Candles: 0, Spline: 0 }
        let spline
        chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler(layers) {
                for (const layer of layers) {
                    const type = layer.ovSrc?.type
                    if (!(type in draws)) continue
                    if (type === 'Spline') spline = layer
                    const draw = layer.overlay.draw
                    layer.overlay.draw = ctx => {
                        draws[type]++
                        draw(ctx)
                    }
                }
            }
        })
        const move = async x => {
            chart.cursor = { gridId: 0, visible: true, x, y: 120 }
            chart.update('layout', { immediate: true, layout: false, cursorOnly: true })
            await Promise.resolve()
        }
        const values = () =>
            document.querySelector('.nvjs-ll-data').querySelectorAll('.nvjs-ll-value')
        await move(125)
        const first = window.chartPixels()
        const node = values()[0]
        const open = node.textContent
        await move(410)
        const second = window.chartPixels()
        const warm = { ...draws }
        const labels = [...values()].map(value => value.previousElementSibling.textContent)
        const legendChanged =
            values()[0] === node &&
            node.textContent !== open &&
            Number(node.textContent) === chart.cursor.values[0][0][1]
        chart.update('layout', { immediate: true, layout: false })
        const identical = second === window.chartPixels()
        await move(420)
        chart.range = chart.range.map(value => value - 600000)
        await move(440)
        const afterPan = { ...draws }
        await move(460)
        await move(480)
        const afterMoves = { ...draws }
        const last = chart.hub.mainOv.data.at(-1)
        await chart.updateCandle([last[0], 101, 135, 95, 120, 4000])
        await move(500)
        const afterData = { ...draws }
        // A cursor-dependent overlay must keep drawing even after the cache warms up.
        spline.redrawOnCursor = true
        await move(520)
        await move(540)
        chart.destroy()
        return {
            warm,
            moved: first !== second,
            legendChanged,
            labels,
            identical,
            afterPan,
            afterMoves,
            afterData,
            draws
        }
    })
    assert.deepEqual(result.warm, { Candles: 1, Spline: 1 })
    assert.equal(result.moved, true)
    assert.equal(result.identical, true)
    assert.equal(result.legendChanged, true)
    assert.deepEqual(result.labels, ['O', 'H', 'L', 'C', 'V'])
    for (const key of ['Candles', 'Spline']) {
        assert.equal(result.afterPan[key], 4)
        assert.equal(result.afterMoves[key], 5)
        assert.ok(result.afterData[key] > result.afterMoves[key])
        assert.equal(result.draws[key], result.afterData[key] + 2)
    }
})

test('caches the idle range tool and refreshes measurements across gaps', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const data = window.sampleRows()
        for (const row of data.slice(50)) row[0] += 3 * 60000
        const overlays = [
            { type: 'Candles', data },
            { type: 'RangeTool', data: [], settings: { zIndex: 1000 } }
        ]
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            data: { panes: [{ overlays }] }
        })
        await chart.setSeries(data)
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        chart.range = [data[30][0], data[70][0]]
        chart.update('layout', { immediate: true })
        let draws = 0
        chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler(layers) {
                const tool = layers.find(layer => layer.ovSrc?.type === 'RangeTool')
                const draw = tool.overlay.draw
                tool.overlay.draw = ctx => {
                    draws++
                    draw(ctx)
                }
            }
        })
        const ctx = document.querySelector('.nvjs-grid canvas').getContext('2d')
        const fillText = ctx.fillText.bind(ctx)
        let label
        ctx.fillText = (text, ...args) => {
            if (text.includes(' bars,')) label = text
            fillText(text, ...args)
        }
        function pointer(name, index, y, shiftKey = false) {
            const x = chart.layout.main.time2x(data[index][0]) + 0.5
            chart.cursor = { gridId: 0, visible: true, x, y }
            chart.events.emitSpec('grid-0', 'propagate', {
                name,
                event: { layerX: x, layerY: y, shiftKey, preventDefault() {} }
            })
            chart.update('layout', { immediate: true, layout: false, cursorOnly: true })
        }
        pointer('mousemove', 37, 220)
        pointer('mousemove', 55, 120)
        const idleDraws = draws
        const idle = window.chartPixels()
        pointer('mousedown', 55, 120, true)
        pointer('mousemove', 47, 270)
        const moving = label
        pointer('mousedown', 45, 320)
        const finished = label
        pointer('mousemove', 55, 120)
        const measured = window.chartPixels() !== idle
        pointer('mousedown', 55, 120)
        pointer('mousemove', 55, 120)
        const cleared = window.chartPixels() === idle
        chart.destroy()
        return { idleDraws, moving, finished, measured, cleared }
    })
    assert.deepEqual(result, {
        idleDraws: 1,
        moving: '9 bars, 11m',
        finished: '11 bars, 13m',
        measured: true,
        cleared: true
    })
})

test('loads current history when adding an indicator after local candle updates', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows(2048)
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            data: { panes: [{ overlays: [{ type: 'Candles', data: [] }] }] }
        })
        window.chart = chart
        await chart.setSeries(rows)
        const add = () => chart.addIndicator(0, { type: 'SMA', props: { length: 5 } })
        const last = rows.at(-1)[0]
        await chart.updateCandle([last, 100, 120, 90, 109, 20])
        await chart.updateCandle([last + 60000, 110, 125, 105, 121, 21])
        const id = await add()
        const verify = () => {
            const output = window.indicator().data
            return (
                Array.isArray(output) &&
                Array.isArray(output[500]) &&
                output[500][1] === rows.slice(496, 501).reduce((sum, row) => sum + row[4], 0) / 5 &&
                output.length === chart.hub.mainOv.data.length &&
                output.at(-1)[0] === chart.hub.mainOv.data.at(-1)[0] &&
                Math.abs(output.at(-1)[1] - window.expectedSma()) < 1e-8
            )
        }
        const added = verify()
        await chart.removeIndicator(0, id)
        const removed = !window.indicator()
        await chart.updateCandle([last + 60000, 120, 155, 110, 141, 23])
        await add()
        const readded = verify()
        chart.destroy()
        return { added, removed, readded }
    })
    assert.deepEqual(result, { added: true, removed: true, readded: true })
})

test('the first indicator includes a tick sent during its history upload', async t => {
    const page = await openChartPage(t)
    const averages = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const results = []
        for (const action of ['execScripts', 'uploadAndExec']) {
            const chart = new NightVision('chart', {
                width: 900,
                height: 500,
                data: { panes: [{ overlays: [{ type: 'Candles', data: [] }] }] }
            })
            const data = Array.from({ length: 2048 }, (_, i) =>
                [1704067200000 + i * 60000, 100, 150, 90, 100, 150]
            )
            await chart.setSeries(data)
            chart.hub.panes()[0].scripts.push({
                type: 'SMA', uuid: 'first-sma', props: { length: 5 }, settings: {}
            })
            const calculation = chart.se[action]()
            chart.hub.mainOv.data.at(-1)[4] = 125
            await Promise.all([calculation, chart.se.updateData()])
            const output = chart.hub.allOverlays().find(overlay => overlay.prod === 'first-sma')
            results.push(output.data.at(-1)[1])
            chart.destroy()
        }
        return results
    })
    assert.deepEqual(averages, [105, 105])
})

test('the worker combines rapid indicator edits during a history calculation', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        window.createChart()
        const chart = window.chart
        const data = window.sampleRows(50000)
        await chart.setSeries(data)
        const id = window.indicator().prod
        const lengths = [6, 7, 8, 9, 10, 11, 12]
        let runs = 0
        chart.ww.worker.addEventListener('message', ({ data }) => {
            if (data.type === 'engine-state' && data.data.running) runs++
        })
        await Promise.all(lengths.map(length => chart.se.updateScriptProps({ [id]: { length } })))
        const length = lengths.at(-1)
        const expected = data.slice(-length).reduce((sum, row) => sum + row[4], 0) / length
        const actual = window.indicator().data.at(-1)[1]
        chart.destroy()
        return { runs, edits: lengths.length, actual, expected }
    })
    assert.ok(result.runs > 0 && result.runs < result.edits, JSON.stringify(result))
    assert.ok(Math.abs(result.actual - result.expected) < 1e-8, JSON.stringify(result))
})

test('dense translucent candles keep gaps and color at double pixel density', async t => {
    const page = await openChartPage(t, 2)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const data = Array.from({ length: 2400 }, (_, i) => {
            const gaps = Math.max(0, Math.floor((i - 1500) / 71))
            const time = 1704067200000 + (i + gaps) * 60000
            const open = 100 + (i % 7 === 0 ? 12 : 0)
            const close = open + (i % 3) - 1
            return [time, open, open + 2, open - 2, close, i % 53]
        })
        const props = { colorBodyUp: '#029b3388', colorBodyDw: '#9b20209f', showAvgVolume: false }
        const chart = new NightVision('chart', {
            width: 540,
            height: 300,
            data: { panes: [{ overlays: [{ type: 'Candles', data, props }] }] }
        })
        await chart.setSeries(data)
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        let candles
        chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler: layers => {
                candles = layers.find(layer => layer.ovSrc?.type === 'Candles')
            }
        })
        const { lib, $core, $props } = candles.env
        const ctx = document.querySelector('.nvjs-grid canvas').getContext('2d')
        const pixels = (draw, opacity) => {
            ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
            ctx.save()
            ctx.globalAlpha = opacity
            draw(ctx)
            ctx.restore()
            return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data
        }
        // The public primitives draw every bar separately in the original order.
        const drawAll = ctx => {
            const parts = lib.layoutCnv($core)
            for (const [part, draw, color] of [
                ['Wicks', lib.candleWick, 'colorWick'],
                ['Bodies', lib.candleBody, 'colorBody'],
                ['Volbars', lib.volumeBar, 'colorVol']
            ]) {
                for (const dir of ['Dw', 'Up']) {
                    ctx.beginPath()
                    ctx.lineWidth = 1
                    ctx.strokeStyle = $props[color + dir]
                    for (const bar of parts[dir.toLowerCase() + part]) draw(ctx, bar, $core.layout)
                    ctx.stroke()
                }
            }
        }
        function matches(start, end, opacity) {
            chart.range = [data[start][0], data[end][0]]
            chart.update('layout', { immediate: true })
            const reference = pixels(drawAll, opacity)
            const actual = pixels(candles.overlay.draw, opacity)
            return reference.some(channel => channel > 0) &&
                actual.every((channel, i) => channel === reference[i])
        }
        const continuous = matches(15, 1500, 1)
        const gaps = matches(0, 2399, 1)
        const translucent = matches(0, 2399, 0.73)
        chart.destroy()
        return { continuous, gaps, translucent }
    })
    assert.deepEqual(result, { continuous: true, gaps: true, translucent: true })
})

test('Splines draws series that start after the first row and skips absent columns', async t => {
    const page = await openChartPage(t)
    const strokes = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const data = window.sampleRows()
        const lines = data.map(([t], i) => i >= 40 && i <= 50 ? [t, 105, 110] : [t, 105])
        const overlays = [{ type: 'Candles', data }, { type: 'Splines', data: lines }]
        const chart = new NightVision('chart', {
            width: 900, height: 500, data: { panes: [{ overlays }] }
        })
        await chart.setSeries(data)
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        let splines
        chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler(layers) {
                splines = layers.find(layer => layer.ovSrc?.type === 'Splines')
            }
        })
        const count = (start, end) => {
            chart.range = [data[start][0], data[end][0]]
            chart.update('layout', { immediate: true })
            const paths = []
            let points = 0
            splines.overlay.draw({
                beginPath() { points = 0 },
                lineTo(x, y) { if (Number.isFinite(y)) points++ },
                stroke() { paths.push(points) }
            })
            return paths
        }
        const results = [count(30, 60), count(5, 35)]
        chart.destroy()
        return results
    })
    assert.deepEqual(strokes, [[33, 11], [33]])
})

test('Bollinger Bands draw only the visible rows and their neighbors', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const data = window.sampleRows(2048)
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            data: { panes: [{ overlays: [{ type: 'Candles', data }] }] }
        })
        await chart.addIndicator(0, { type: 'BB', props: { length: 20 } })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        chart.range = [data[1000][0], data[1049][0]]
        chart.update('layout', { immediate: true })
        let band
        chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler: layers => {
                band = layers.find(layer => layer.ovSrc?.type === 'Band')
            }
        })
        const { view, layout } = band.env.$core
        const strokes = []
        let vertices = 0
        band.overlay.draw({
            beginPath() {
                vertices = 0
            },
            lineTo(x) {
                if (x < -2 * layout.pxStep || x > layout.width + 2 * layout.pxStep) {
                    throw Error('Band projected a row outside the view')
                }
                vertices++
            },
            fill() {},
            stroke() {
                strokes.push(vertices)
            }
        })
        chart.destroy()
        return { strokes, visible: view.i2 - view.i1 + 1 }
    })
    assert.deepEqual(result.strokes, [result.visible, result.visible, result.visible])
})

for (const density of [1.25, 2]) {
    test(`moving and hiding crosshairs leaves no trails at ${density}× density`, async t => {
        const page = await openChartPage(t, density)
        const result = await page.evaluate(async () => {
            const { NightVision } = await import('night-vision-ts')
            const data = window.sampleRows()
            const chart = new NightVision('chart', {
                width: 650,
                height: 440,
                colors: { cross: '#ff00ff90' },
                data: {
                    panes: [
                        { overlays: [{ type: 'Candles', data }] },
                        { overlays: [{ type: 'Candles', data }] }
                    ]
                }
            })
            await chart.setSeries(data)
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            chart.range = [data[10][0], data[65][0]]
            const grids = [...document.querySelectorAll('.nvjs-grid canvas')]
            let clippedAtEdge = false
            for (const canvas of grids) {
                const ctx = canvas.getContext('2d')
                const drawImage = ctx.drawImage.bind(ctx)
                ctx.drawImage = (source, ...args) => {
                    if (args.length === 8) {
                        const [x, y, w, h] = args
                        if (x < 0 || y < 0 || x + w > source.width || y + h > source.height) {
                            throw new Error('Cache copy extends beyond the source canvas')
                        }
                        if (x === 0 && w < source.width) clippedAtEdge = true
                    }
                    drawImage(source, ...args)
                }
            }
            const flush = () =>
                chart.update('layout', { immediate: true, layout: false, cursorOnly: true })
            let draws = 0
            chart.events.emitSpec('grid-0', 'run-grid-task', {
                handler(layers) {
                    const candles = layers.find(layer => layer.ovSrc?.type === 'Candles')
                    const draw = candles.overlay.draw
                    candles.overlay.draw = ctx => {
                        draws++
                        draw(ctx)
                    }
                }
            })
            const matchesFreshDraw = () => {
                const expected = grids.map(canvas => canvas.toDataURL())
                // Invalidate both caches and draw every layer again. Keep the same
                // snapshot step because WebKit rasterizes differently without it.
                const before = draws
                document.dispatchEvent(new Event('visibilitychange'))
                flush()
                return draws === before + 1 &&
                    grids.every((canvas, i) => expected[i] === canvas.toDataURL())
            }
            const move = () => {
                for (let i = 0; i < 30; i++) {
                    chart.cursor = {
                        gridId: i % 2,
                        visible: true,
                        x: i === 3 ? 0.25 : i * 19 + 0.25,
                        y: (i * 13) % 97 + 0.75
                    }
                    chart.setCrosshairAtTime(data[65 - i][0])
                    flush()
                }
            }
            move()
            const moving = matchesFreshDraw()
            move()
            chart.cursor = { visible: false }
            chart.setCrosshairAtTime(null)
            flush()
            const hidden = matchesFreshDraw()
            chart.destroy()
            return { grids: grids.length, moving, hidden, clippedAtEdge }
        })
        assert.deepEqual(result, { grids: 2, moving: true, hidden: true, clippedAtEdge: true })
    })
}

// One or two charts with stable UUIDs, so replacing the data keeps the panes.
async function createRefreshPage(t, { indexBased = false, touch = false, line = false, measure = false, charts = 1 } = {}) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, hasTouch: touch })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    t.after(async () => {
        await context.close()
        assert.deepEqual(errors, [])
    })
    await page.addInitScript(touch => {
        if (touch) window.onorientationchange = null
        // Live listeners on targets that outlive a refresh
        const live = new Map()
        window.listeners = () => [...live].reduce((sum, [target, handlers]) =>
            sum + (target.isConnected === false ? 0 : handlers.length), 0)
        const { addEventListener, removeEventListener } = EventTarget.prototype
        const list = target => {
            const counted = target === window || target === document || target instanceof HTMLCanvasElement
            if (counted && !live.has(target)) live.set(target, [])
            return counted ? live.get(target) : []
        }
        const find = (handlers, type, handler) => handlers.findIndex(h => h[0] === type && h[1] === handler)
        EventTarget.prototype.addEventListener = function (type, handler, options) {
            const handlers = list(this)
            if (find(handlers, type, handler) < 0) handlers.push([type, handler])
            return addEventListener.call(this, type, handler, options)
        }
        EventTarget.prototype.removeEventListener = function (type, handler, options) {
            const handlers = list(this)
            const i = find(handlers, type, handler)
            if (i >= 0) handlers.splice(i, 1)
            return removeEventListener.call(this, type, handler, options)
        }
    }, touch)
    await page.goto(origin)
    await page.evaluate(async ({ indexBased, line, measure, charts }) => {
        const { NightVision } = await import('night-vision-ts')
        const row = i => {
            const close = 100 + 10 * Math.sin(i / 20)
            return [1704067200000 + i * 60000, close - 0.5, close + 1, close - 1, close, 10]
        }
        let rows = Array.from({ length: 600 }, (_, i) => row(i))
        const lines = [{ type: 'segment', p1: [row(420)[0], 100], p2: [row(470)[0], 100], uuid: 'line' }]
        const makeData = () => ({
            indexBased,
            panes: [{
                uuid: 'pane',
                overlays: [
                    { uuid: 'main', type: 'Candles', main: true, data: rows.slice() },
                    ...(line ? [{ uuid: 'tool', type: 'LineTool', data: [], dataExt: { lines } }] : []),
                    ...(measure ? [{ uuid: 'range', type: 'RangeTool', data: [] }] : [])
                ],
                scripts: [{ uuid: 'sma', type: 'SMA', props: { length: 5 } }]
            }]
        })
        document.getElementById('chart').remove()
        window.instances = Array.from({ length: charts }, (_, i) => {
            const target = document.createElement('div')
            target.id = `target-${i}`
            document.body.append(target)
            return new NightVision(target, {
                id: `refresh-${i}`, width: 900, height: 400, data: makeData()
            })
        })
        const chart = window.instances[0]
        const frame = () => new Promise(requestAnimationFrame)
        let first = 0
        window.view = {
            row, lines, frame, chart, makeData,
            // Pause the next recalculation until the returned function is called
            hold: () => {
                const loadScripts = chart.hub.loadScripts
                let finish
                const held = new Promise(resolve => { finish = resolve })
                chart.hub.loadScripts = async function (...args) {
                    delete chart.hub.loadScripts
                    await held
                    return loadScripts.apply(this, args)
                }
                return finish
            },
            // Main candle time under a horizontal position, in candles
            under: x => {
                const ti = chart.layout.main.x2ti(x)
                return indexBased ? ti + (chart.hub.mainOv.data[0][0] - row(0)[0]) / 60000 : (ti - row(0)[0]) / 60000
            },
            refresh: {
                data: async c => { c.data = makeData() },
                series: c => c.setSeries(rows, { resetRange: false }),
                prepend: async c => {
                    const older = Array.from({ length: 50 }, (_, i) => row(first - 50 + i))
                    await c.prependSeries(older)
                    first -= 50
                    rows = [...older, ...rows]
                },
                tick: c => c.updateCandle(row(599))
            },
            ready: async () => {
                for (let i = 0; i < 4; i++) await frame()
                await new Promise(resolve => setTimeout(resolve, 30))
            }
        }
        await Promise.all(window.instances.map(c => c.setSeries(rows)))
        for (const c of window.instances) c.range = indexBased ? [400, 500] : [row(400)[0], row(500)[0]]
    }, { indexBased, line, measure, charts })
    // Pointer handlers load lazily.
    await page.waitForFunction(count =>
        [...document.querySelectorAll('.nvjs-grid canvas')].filter(c => c.style.touchAction === 'none').length === count, charts)
    await page.evaluate(() => window.view.ready())
    const under = x => page.evaluate(async x => {
        await window.view.frame()
        await window.view.frame()
        return window.view.under(x)
    }, x)
    const near = (actual, expected, message) =>
        assert.ok(Math.abs(actual - expected) < 0.8, `${message}: ${actual} instead of ${expected}`)
    return { page, context, under, near }
}

for (const indexBased of [false, true]) {
    test(`a drag keeps its candle under the pointer through data refreshes, index mode ${indexBased}`, async t => {
        const { page, under, near } = await createRefreshPage(t, { indexBased, charts: 2 })
        // Listeners settle once the first refresh is done.
        await page.evaluate(async () => { await window.view.refresh.series(window.view.chart); await window.view.ready() })
        const before = await page.evaluate(() => ({ count: window.listeners(), peer: [...window.instances[1].range] }))
        const start = await under(300)
        await page.mouse.move(300, 200)
        await page.mouse.down()
        let x = 300
        const drag = async message => {
            x += 15
            await page.mouse.move(x, 200, { steps: 3 })
            near(await under(x), start, message)
        }
        await drag('before a refresh')
        for (const type of ['tick', 'data', 'series', 'prepend', 'tick', 'data']) {
            await page.evaluate(async type => {
                await window.view.refresh[type](window.view.chart)
                await window.view.refresh[type === 'prepend' ? 'series' : type](window.instances[1])
                await window.view.ready()
            }, type)
            near(await under(x), start, `after ${type}, before moving`)
            await drag(`after ${type}`)
        }
        // The pointer moves while the worker still recalculates longer history.
        await page.evaluate(() => {
            const { chart, refresh, hold } = window.view
            window.finishWorker = hold()
            window.pending = refresh.prepend(chart)
        })
        await page.waitForFunction(() => !Object.hasOwn(window.view.chart.hub, 'loadScripts'))
        await drag('during the recalculation')
        await page.evaluate(async () => {
            window.finishWorker()
            await window.pending
            await window.view.ready()
        })
        await drag('after the recalculation')
        // Several refreshes at once
        await page.evaluate(async () => {
            const { chart, refresh, ready } = window.view
            await Promise.all([refresh.series(chart), refresh.series(chart), refresh.prepend(chart), refresh.data(chart)])
            await ready()
        })
        await page.mouse.up()
        const after = await page.evaluate(() => ({
            count: window.listeners(), peer: [...window.instances[1].range], locked: window.view.chart.cursor.locked
        }))
        assert.deepEqual(after, { ...before, locked: false })
        const range = await page.evaluate(() => [...window.view.chart.range])
        await page.mouse.move(x - 100, 200)
        assert.deepEqual(await page.evaluate(() => [...window.view.chart.range]), range, 'released')
    })
}

test('a drag continues from the new view when a refresh resets the range', async t => {
    const { page } = await createRefreshPage(t)
    await page.mouse.move(300, 200)
    await page.mouse.down()
    await page.mouse.move(500, 200, { steps: 4 })
    const [reset, width] = await page.evaluate(async () => {
        const { chart, row, ready } = window.view
        await chart.setSeries(Array.from({ length: 900 }, (_, i) => row(i)))
        await ready()
        return [[...chart.range], chart.layout.main.width]
    })
    await page.mouse.move(530, 200, { steps: 3 })
    const range = await page.evaluate(() => [...window.view.chart.range])
    await page.mouse.up()
    const shift = (30 / width) * (reset[1] - reset[0])
    assert.ok(Math.abs(range[0] - reset[0] + shift) < 1000 && Math.abs(range[1] - reset[1] + shift) < 1000,
        JSON.stringify({ reset, range, shift }))
})

test('touch pan, momentum and pinch continue through data refreshes', { skip: browserName !== 'chromium' }, async t => {
    const { page, context, under, near } = await createRefreshPage(t, { indexBased: true, touch: true })
    const cdp = await context.newCDPSession(page)
    const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: points.map((x, id) => ({ x, y: 200, id }))
    })
    const refresh = type => page.evaluate(async type => {
        await window.view.refresh[type](window.view.chart)
        await window.view.ready()
    }, type)
    await touch('touchStart', 300)
    await touch('touchMove', 320)
    await touch('touchMove', 340)
    const start = await under(340)
    for (const [i, type] of ['data', 'prepend', 'series'].entries()) {
        await refresh(type)
        await touch('touchMove', 370 + i * 30)
        near(await under(370 + i * 30), start, `pan after ${type}`)
    }
    await touch('touchEnd')

    // A quick swipe, refreshed at its first momentum step
    await page.waitForTimeout(50)
    const steps = page.evaluate(() => new Promise(resolve => {
        const { chart } = window.view
        const positions = []
        const position = () => chart.range[1] - chart.hub.mainOv.data.length
        window.swipeEnded = false
        chart.events.on('momentum:$range-update', () => {
            if (!window.swipeEnded) return
            positions.push(position())
            if (positions.length === 1) window.view.refresh.prepend(chart)
            if (positions.length === 3) window.view.refresh.data(chart)
        })
        setTimeout(() => {
            chart.events.off('momentum')
            resolve(positions.length)
        }, 900)
        addEventListener('touchend', () => { window.swipeEnded = true }, { capture: true, once: true })
    }))
    await touch('touchStart', 300)
    for (let x = 330; x <= 500; x += 34) await touch('touchMove', x)
    await touch('touchEnd')
    assert.ok(await steps > 5, `momentum steps: ${await steps}`)

    const span = () => page.evaluate(async () => {
        await window.view.ready()
        const { range } = window.view.chart
        return range[1] - range[0]
    })
    await touch('touchStart', 300, 500)
    await touch('touchMove', 290, 510)
    await touch('touchMove', 280, 520)
    const pinched = await span()
    await refresh('prepend')
    assert.ok(Math.abs(await span() - pinched) < 1e-6)
    await touch('touchMove', 250, 550)
    const zoomed = await span()
    assert.ok(Math.abs(zoomed / pinched - 240 / 300) < 0.05, `pinch: ${pinched} to ${zoomed}`)
    await touch('touchEnd')
})

test('a drag ends when its pane is replaced or the chart is destroyed', async t => {
    const { page } = await createRefreshPage(t)
    const range = () => page.evaluate(() => [...window.view.chart.range])
    await page.mouse.move(300, 200)
    await page.mouse.down()
    await page.mouse.move(340, 200, { steps: 3 })
    await page.evaluate(async () => { await window.view.chart.addPane(); await window.view.ready() })
    const stopped = await range()
    await page.mouse.move(440, 200, { steps: 3 })
    assert.deepEqual(await range(), stopped)
    assert.equal(await page.evaluate(() => window.view.chart.cursor.locked), false)
    await page.mouse.up()
    await page.mouse.down()
    await page.mouse.move(400, 200, { steps: 3 })
    assert.notDeepEqual(await range(), stopped)
    await page.evaluate(() => window.view.chart.destroy())
    await page.mouse.move(300, 200, { steps: 3 })
    await page.mouse.up()
})

test('a refresh ends a line edit without moving the chart, and a pan does not add a line', async t => {
    const { page, under, near } = await createRefreshPage(t, { line: true })
    const range = () => page.evaluate(() => [...window.view.chart.range])
    const pin = await page.evaluate(() => {
        const { chart, lines } = window.view
        const { x, y } = document.querySelector('.nvjs-grid canvas').getBoundingClientRect()
        const { main } = chart.layout
        // The line's hit test misses its very end.
        return [x + main.time2x(lines[0].p1[0]) + 5, y + main.value2y(100)]
    })
    // Hovering and selecting the line shows its pins.
    await page.mouse.move(pin[0], pin[1], { steps: 3 })
    await page.mouse.move(pin[0] + 1, pin[1]) // The tool sees the previous position
    await page.waitForTimeout(50)
    await page.mouse.down()
    await page.mouse.move(pin[0] + 20, pin[1] + 20, { steps: 3 })
    const before = await range()
    assert.equal(await page.evaluate(() => window.view.chart.meta.scrollLock), true)
    await page.evaluate(async () => { await window.view.refresh.data(window.view.chart); await window.view.ready() })
    await page.mouse.move(pin[0] + 120, pin[1] + 40, { steps: 3 })
    assert.deepEqual(await range(), before)
    await page.mouse.up()

    // Refresh between the press and the first move
    const start = await under(600)
    await page.mouse.move(600, 60)
    await page.mouse.down()
    await page.evaluate(async () => { await window.view.refresh.data(window.view.chart); await window.view.ready() })
    await page.mouse.move(650, 60, { steps: 3 })
    await page.waitForTimeout(1100) // Longer than the hold that starts a line
    await page.mouse.move(700, 60, { steps: 3 })
    near(await under(700), start, 'pan')
    await page.mouse.up()
    assert.equal(await page.evaluate(() => window.view.lines.length), 1)
})

test('the settings window keeps unsaved edits through refreshes until its indicator is removed', async t => {
    const { page } = await createRefreshPage(t, { charts: 2 })
    const panel = page.locator('.nvjs-indicator-settings-panel')
    const open = async () => {
        await page.locator('#target-0 .nvjs-legend-line', { hasText: 'SMA' }).hover({ position: { x: 8, y: 8 } })
        await page.locator('.nvjs-gear').click()
    }
    await open()
    const input = panel.locator('input[type=number]').first()
    await input.fill('20')
    await page.evaluate(() => { window.openPanel = document.querySelector('.nvjs-indicator-settings-panel') })
    const refresh = action => page.evaluate(async action => {
        const { chart, refresh, ready } = window.view
        if (action === 'addPane') await chart.addPane()
        else if (action === 'peer') await refresh.data(window.instances[1])
        else await refresh[action](chart)
        await ready()
    }, action)
    for (const action of ['data', 'series', 'prepend', 'tick', 'addPane', 'peer', 'data']) {
        await refresh(action)
        assert.equal(await input.inputValue({ timeout: 1000 }), '20', action)
        assert.ok(await page.evaluate(() => window.openPanel.isConnected && window.openPanel.contains(document.activeElement)), action)
    }
    await panel.getByRole('button', { name: 'Apply' }).click()
    await panel.waitFor({ state: 'detached', timeout: 5000 })
    const applied = await page.evaluate(async () => {
        await window.view.ready()
        const { chart } = window.view
        const overlay = chart.hub.allOverlays().find(ov => ov.prod)
        const expected = chart.hub.mainOv.data.slice(-20).reduce((sum, row) => sum + row[4], 0) / 20
        return [overlay.settings.indicatorProps.length, Math.abs(overlay.data.at(-1)[1] - expected) < 1e-8]
    })
    assert.deepEqual(applied, [20, true])

    await open()
    await panel.waitFor()
    await page.evaluate(async () => { await window.view.chart.removeIndicator('pane', 'sma'); await window.view.ready() })
    assert.equal(await panel.count(), 0)
    assert.equal(await page.locator('#target-1 .nvjs-legend-line', { hasText: 'SMA' }).count(), 1)
})

// Refreshes after which the old range or speed means something else
const viewChanges = {
    'to index mode': () => { const { chart, makeData } = window.view; chart.data = { ...makeData(), indexBased: true } },
    'to time mode': () => { const { chart, makeData } = window.view; chart.data = { ...makeData(), indexBased: false } },
    'to another series': () => {
        const { chart, row } = window.view
        chart.setSeries(Array.from({ length: 900 }, (_, i) => row(i + 5000)))
    },
    'to five minutes': () => {
        const { chart, row } = window.view
        chart.setSeries(Array.from({ length: 600 }, (_, i) => row(i * 5)), { resetRange: false })
    }
}

for (const [change, apply] of Object.entries(viewChanges)) {
    const indexBased = change === 'to time mode'
    test(`a drag and the wheel use the new view after a refresh ${change}`, async t => {
        const { page } = await createRefreshPage(t, { indexBased })
        const range = () => page.evaluate(async () => {
            await window.view.frame()
            await window.view.frame()
            return [...window.view.chart.range, window.view.chart.layout.main.width]
        })
        await page.mouse.move(300, 200)
        await page.mouse.down()
        await page.mouse.move(400, 200, { steps: 3 })
        // The first move comes before the chart has a layout for the new view
        const [start, moved] = await page.evaluate(async apply => {
            const { chart, hold } = window.view
            window.finishWorker = hold()
            ;(0, eval)(`(${apply})`)()
            while (Object.hasOwn(chart.hub, 'loadScripts')) await new Promise(resolve => setTimeout(resolve))
            const start = [...chart.range]
            document.querySelector('.nvjs-grid canvas').dispatchEvent(new PointerEvent('pointermove', {
                pointerId: 1, pointerType: 'mouse', button: -1, buttons: 1, clientX: 410, clientY: 200, bubbles: true
            }))
            return [start, [...chart.range]]
        }, apply.toString())
        assert.ok(Math.abs(moved[1] - moved[0] - (start[1] - start[0])) < 1e-3 && moved[0] < start[0],
            `first move: ${JSON.stringify({ start, moved })}`)
        const expectPan = async (from, pixels, message) => {
            const to = await range()
            const pan = (from[0] - to[0]) / (from[1] - from[0]) * from[2]
            const span = (to[1] - to[0]) / (from[1] - from[0])
            assert.ok(Math.abs(pan - pixels) < 1 && Math.abs(span - 1) < 1e-6,
                `${message}: ${JSON.stringify({ from, to, pan })}`)
            return to
        }
        await page.mouse.move(420, 200, { steps: 2 })
        start.push((await range())[2])
        assert.equal(await page.evaluate(() => window.view.chart.layout.indexBased),
            change === 'to index mode')
        const during = await expectPan(start, 20, 'during the recalculation')
        await page.evaluate(async () => { window.finishWorker(); await window.view.ready() })
        await expectPan(during, 0, 'recalculated')
        const settled = await range()
        await page.mouse.move(450, 200, { steps: 2 })
        const end = await expectPan(settled, 30, 'afterwards')
        await page.mouse.up()
        await page.mouse.wheel(0, 120)
        const zoomed = await range()
        assert.equal(zoomed[1], end[1])
        const interval = await page.evaluate(() => window.view.chart.scan.interval)
        const candles = (end[0] - zoomed[0]) / interval
        assert.ok(Math.abs(candles) > 0 && Math.abs(candles) < 60, `zoomed ${candles} candles`)
    })

    test(`momentum stops and a pinch continues after a refresh ${change}`, { skip: browserName !== 'chromium' }, async t => {
        const { page, context } = await createRefreshPage(t, { indexBased, touch: true })
        const cdp = await context.newCDPSession(page)
        const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', {
            type, touchPoints: points.map((x, id) => ({ x, y: 200, id }))
        })
        await page.evaluate(apply => {
            const { chart, frame } = window.view
            window.stopped = new Promise(resolve => {
                addEventListener('touchend', () => {
                    chart.events.on('swipe:$range-update', async () => {
                        chart.events.off('swipe')
                        await null // After the momentum step
                        ;(0, eval)(`(${apply})`)()
                        await new Promise(resolve => setTimeout(resolve, 60))
                        await frame()
                        const before = [...chart.range]
                        await new Promise(resolve => setTimeout(resolve, 300))
                        resolve([before, [...chart.range]])
                    })
                }, { capture: true, once: true })
            })
        }, apply.toString())
        await touch('touchStart', 300)
        for (let x = 330; x <= 500; x += 34) await touch('touchMove', x)
        await touch('touchEnd')
        const [before, after] = await page.evaluate(() => window.stopped)
        assert.deepEqual(after, before)

        // Go back to the first view and change it again during a pinch
        await page.evaluate(async indexBased => {
            const { chart, makeData, row, ready } = window.view
            chart.data = { ...makeData(), indexBased }
            await ready()
            chart.range = indexBased ? [400, 500] : [row(400)[0], row(500)[0]]
            await ready()
        }, indexBased)
        const span = () => page.evaluate(async () => {
            await window.view.ready()
            return window.view.chart.range[1] - window.view.chart.range[0]
        })
        await touch('touchStart', 300, 500)
        await touch('touchMove', 290, 510)
        await touch('touchMove', 280, 520)
        await page.evaluate(apply)
        const pinched = await span()
        await touch('touchMove', 270, 530)
        const zoomed = await span()
        assert.ok(Math.abs(zoomed / pinched - 240 / 260) < 0.02, `pinch: ${pinched} to ${zoomed}`)
        await touch('touchEnd')
    })
}

test('a drag does not jump when new prices resize the grid', async t => {
    const { page } = await createRefreshPage(t)
    const view = () => page.evaluate(() => [window.view.chart.range[0], window.view.chart.layout.main.width])
    await page.mouse.move(300, 200)
    await page.mouse.down()
    await page.mouse.move(675, 200, { steps: 5 })
    const [, width] = await view()
    await page.evaluate(async () => {
        const { chart, row, ready } = window.view
        await chart.setSeries(Array.from({ length: 600 }, (_, i) => row(i).map((x, k) => k ? Math.round(x) : x)), { resetRange: false })
        await ready()
    })
    const [start, resized] = await view()
    assert.notEqual(resized, width)
    await page.mouse.move(677, 200)
    const [end] = await view()
    await page.mouse.up()
    const pixels = (start - end) / (100 * 60000) * resized
    assert.ok(Math.abs(pixels - 2) < 0.1, `moved ${pixels} px`)
})

test('a refresh resets trackpad detection', async t => {
    const { page } = await createRefreshPage(t)
    const zoom = () => page.evaluate(async () => {
        await window.view.ready()
        const wheel = deltas => document.querySelector('.nvjs-grid canvas').dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, ...deltas }))
        window.wheel = wheel
        wheel({ deltaY: 4 }) // The wheel library scales by the smallest step seen
        window.view.chart.range = [window.view.row(400)[0], window.view.row(500)[0]]
        const before = window.view.chart.range[0]
        wheel({ deltaY: 120 })
        return Math.abs(before - window.view.chart.range[0])
    })
    const mouse = await zoom()
    await page.evaluate(async () => {
        const { chart, refresh, ready } = window.view
        window.wheel({ deltaX: 4, deltaY: 4 })
        await refresh.series(chart)
        await ready()
    })
    const after = await zoom()
    assert.ok(mouse > 0 && Math.abs(after / mouse - 1) < 0.05, `${mouse} before, ${after} after`)
})

test('the settings window closes when its script changes type', async t => {
    const { page } = await createRefreshPage(t)
    const panel = page.locator('.nvjs-indicator-settings-panel')
    await page.locator('.nvjs-legend-line', { hasText: 'SMA' }).hover({ position: { x: 8, y: 8 } })
    await page.locator('.nvjs-gear').click()
    await panel.locator('input[type=number]').first().fill('24')
    const update = patch => page.evaluate(async patch => {
        await window.view.chart.updateIndicator('pane', 'sma', patch)
        await window.view.ready()
    }, patch)
    await update({ props: { length: 7 } })
    assert.equal(await panel.locator('input[type=number]').first().inputValue({ timeout: 1000 }), '24')
    // Closed before the recalculation ends, so Apply cannot reach the new type
    await page.evaluate(async () => {
        const { chart, hold, frame } = window.view
        window.finishWorker = hold()
        window.pending = chart.updateIndicator('pane', 'sma', { type: 'BB' })
        while (Object.hasOwn(chart.hub, 'loadScripts')) await frame()
        await frame()
    })
    assert.equal(await panel.count(), 0)
    await page.evaluate(async () => { window.finishWorker(); await window.pending; await window.view.ready() })
    assert.equal(await panel.count(), 0)
})

test('a refresh ends a held Shift measurement without moving the chart', async t => {
    const { page } = await createRefreshPage(t, { measure: true })
    const range = () => page.evaluate(() => [...window.view.chart.range])
    await page.keyboard.down('Shift')
    await page.mouse.move(300, 200)
    await page.mouse.down()
    await page.mouse.move(320, 220, { steps: 3 })
    await page.evaluate(async () => { await window.view.refresh.data(window.view.chart); await window.view.ready() })
    const before = await range()
    await page.mouse.move(420, 240, { steps: 3 })
    assert.deepEqual(await range(), before)
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await page.mouse.down()
    await page.mouse.move(480, 240, { steps: 3 })
    assert.notDeepEqual(await range(), before)
    await page.mouse.up()
})

for (const indexBased of [false, true]) {
    test(`a drag returns to its start when the grid changes width without a refresh, index mode ${indexBased}`, async t => {
        const { page } = await createRefreshPage(t, { indexBased })
        // Prices lose a digit after candle 375, so panning there widens the grid.
        const refresh = () => page.evaluate(async () => {
            const { chart, row, ready } = window.view
            chart.hub.mainOv.settings.precision = 5
            await chart.setSeries(Array.from({ length: 600 }, (_, i) => {
                const price = i < 375 ? 101000 + i % 7 : 99000 + i % 7
                return [row(i)[0], price, price + 2, price - 2, price + 1, 10]
            }), { resetRange: false })
            await ready()
        })
        await refresh()
        const start = await page.evaluate(() => [...window.view.chart.range])
        const drag = async (from, to) => {
            const widths = new Set()
            const step = Math.sign(to - from) * 40
            for (let x = from + step; x !== to + step; x += step) {
                await page.mouse.move(x, 200)
                widths.add(await page.evaluate(async () => {
                    await window.view.frame()
                    await window.view.frame()
                    return window.view.chart.layout.main.width
                }))
            }
            return widths.size
        }
        await page.mouse.move(160, 200)
        await page.mouse.down()
        assert.ok(await drag(160, 760) > 1, 'the width changes')
        await drag(760, 160)
        assert.deepEqual(await page.evaluate(() => [...window.view.chart.range]), start)

        // After a refresh, too, only the refresh itself corrects the width
        await drag(160, 200)
        await refresh()
        const refreshed = await page.evaluate(() => [...window.view.chart.range])
        await drag(200, 760)
        await drag(760, 200)
        assert.deepEqual(await page.evaluate(() => [...window.view.chart.range]), refreshed)
        await page.mouse.up()
    })
}
