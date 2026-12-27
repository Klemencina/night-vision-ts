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

                await t.test('updates indicators once per candle batch and preserves the visible range', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const original = chart.hub.mainOv.data
                        const output = window.indicator().data
                        const range = [...chart.range]
                        const exec = chart.ww.exec.bind(chart.ww)
                        const calls = []
                        chart.ww.exec = (type, data) => {
                            calls.push(type)
                            return exec(type, data)
                        }
                        try {
                            const time = original.at(-1)[0]
                            const row = (minute, close) => [time + minute * 60000, 200, 220, 190, close, 1000]
                            await chart.batch(batch => {
                                for (const [minute, close] of [[0, 200], [0, 201], [1, 202], [3, 203], [3, 204], [4, 205]]) {
                                    batch.updateCandle(row(minute, close))
                                }
                            })
                            await chart.batch(batch => batch.updateCandle(row(5, 206)))
                            const rows = chart.hub.mainOv.data
                            return { calls, range, after: [...chart.range], previousLength: output.length,
                                originalLength: original.length, actual: window.indicator().data.slice(-5),
                                expected: rows.slice(-5).map(([time], i) => [time,
                                    rows.slice(rows.length - 9 + i, rows.length - 4 + i)
                                        .reduce((sum, row) => sum + row[4], 0) / 5]) }
                        } finally {
                            chart.ww.exec = exec
                            await chart.setSeries(original)
                        }
                    })
                    assert.deepEqual(result.calls, ['update-data', 'update-data'])
                    assert.deepEqual(result.after, result.range)
                    assert.equal(result.previousLength, result.originalLength)
                    assert.deepEqual(result.actual, result.expected)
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

test('a candle batch matches a full calculation for the independent built-in indicators', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        window.createChart()
        const chart = window.chart
        await chart.batch(batch => {
            for (const type of Object.keys(chart.scriptHub.iScripts)) {
                if (type !== 'SMA' && type !== 'MFI') batch.addIndicator(0, { type })
            }
        })
        const output = () => chart.hub.allOverlays().filter(ov => ov.prod)
            .map(ov => [ov.name, ov.settings.precision, ov.data])
        const exec = chart.ww.exec.bind(chart.ww)
        const calls = []
        chart.ww.exec = (type, data) => {
            calls.push(type)
            return exec(type, data)
        }
        const last = chart.hub.mainOv.data.at(-1)[0]
        await chart.batch(batch => {
            for (const row of window.sampleRows(32, last)) batch.updateCandle(row)
        })
        const incremental = structuredClone(output())
        // A new decimal place also changes autoPrec(), which is set during initialization.
        const revised = [...chart.hub.mainOv.data.at(-1)]
        revised[4] += 0.5
        await chart.se.uploadData()
        await chart.se.execScripts()
        const full = structuredClone(output())
        await chart.batch(batch => batch.updateCandle(revised))
        const precision = window.indicator().settings.precision
        chart.destroy()
        return { calls, incremental, full, precision }
    })
    assert.deepEqual(result.calls, ['update-data', 'upload-data', 'exec-all-scripts', 'upload-data', 'exec-all-scripts'])
    assert.deepEqual(result.incremental, result.full)
    assert.equal(result.precision, 1)
})

test('live ticks, replacements and indicator edits share the latest output arrays', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const pane = chart.hub.panes()[0]
        const data = rows => ({ panes: [{
            uuid: pane.uuid,
            overlays: [{ type: 'Candles', main: true, data: rows }],
            scripts: [{ uuid: pane.scripts[0].uuid, type: 'SMA', props: { length: 5 } }]
        }] })
        const settle = async () => {
            do {
                await new Promise(resolve => setTimeout(resolve, 0))
            } while (Object.keys(chart.ww.tasks).length)
        }
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(input.history && type === 'update-data' ? 'tail' : type)
            return exec(type, input)
        }
        const rows = window.sampleRows(90)
        await chart.updateCandle(rows[79])
        await chart.batch(b => b.updateCandle(rows[80]))
        await chart.updateCandle(rows[81])
        await chart.updateCandle(rows[81])
        await chart.batch(b => b.updateCandle(rows[82]))
        const original = window.indicator()
        const previous = original.data
        const uuid = original.uuid
        await chart.setSeries(rows.slice(0, 85))
        const reused = original === window.indicator() && original.uuid !== uuid
        await chart.updateCandle(rows[85])
        chart.data = data(rows.slice(0, 87))
        await settle()
        const fresh = window.indicator() !== original
        const unchanged = chart.data
        chart.data = unchanged
        await settle()
        const copied = window.indicator().data
        await chart.addIndicator(0, { type: 'EMA' })
        const retained = copied === window.indicator().data
        const correct = copied.at(-1)[1] === window.expectedSma()
        await chart.removeIndicator(0, 1)
        const current = chart.data
        chart.hub.mainOv.data[4][4]++
        chart.data = current
        await settle()
        const corrected = window.indicator().data[4][1]
        // Consecutive assignments can overlap the verified update.
        chart.data = data(rows.slice(0, 88))
        chart.data = data(rows.slice(0, 89))
        chart.data = data(rows)
        await settle()
        const final = [window.indicator().data.length, window.indicator().data.at(-1)[1], window.expectedSma()]
        const replacement = data(rows)
        delete replacement.panes[0].scripts[0].uuid
        chart.data = replacement
        await settle()
        chart.destroy()
        return { calls, reused, fresh, retained, correct, corrected, lengths: [previous.length, copied.length], final }
    })
    assert.deepEqual(result.calls.slice(0, 10), ['update-data', 'tail', 'update-data', 'update-data',
        'tail', 'tail', 'update-data', 'tail', 'tail', 'edit-scripts'])
    assert.deepEqual(result.calls.slice(10, 15), ['edit-scripts', 'tail', 'upload-data', 'exec-all-scripts', 'tail'])
    assert.deepEqual(result.calls.slice(-2), ['upload-data', 'exec-all-scripts'])
    assert.equal(result.corrected, (102 + 99 + 104 + 101 + 107) / 5)
    assert.deepEqual(result.lengths, [83, 87])
    assert.ok(result.reused && result.fresh && result.retained && result.correct)
    assert.deepEqual(result.final, [90, result.final[2], result.final[2]])
})

test('a missing pane or replaced output during live ticks invalidates the next refresh', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const paneId = await chart.addPane()
        await chart.addIndicator(paneId, { type: 'SMA', props: { length: 5 } })
        const output = () => chart.hub.panes()[1].overlays.find(ov => ov.prod)
        const rows = window.sampleRows(90)
        const exec = chart.ww.exec.bind(chart.ww)
        const calls = []
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        const results = []
        for (const i of [80, 85]) {
            const panes = chart.data.panes
            const pane = panes[1]
            if (i === 80) panes.pop()
            else output().data = output().data.slice()
            // The missed revision becomes part of the prefix after the append.
            rows[i - 1][4]++
            await chart.updateCandle(rows[i - 1])
            await chart.updateCandle(rows[i])
            if (i === 80) panes.push(pane)
            calls.length = 0
            await chart.batch(b => b.updateCandle(rows[i + 1]))
            await chart.setSeries(rows.slice(0, i + 5))
            results.push(structuredClone({ calls, actual: output().data, expected: window.indicator().data }))
        }
        // An application can also replace a generated array between refreshes.
        calls.length = 0
        output().data = output().data.slice()
        await chart.setSeries(rows)
        await chart.setSeries(rows)
        results.push(structuredClone({ calls, actual: output().data, expected: window.indicator().data }))
        chart.destroy()
        return results
    })
    for (const { calls, actual, expected } of result) {
        assert.deepEqual(actual, expected)
        assert.deepEqual(calls, ['upload-data', 'exec-all-scripts', 'update-data'])
    }
})

test('failed and overlapping ticks force a full batch refresh', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const calls = await page.evaluate(async () => {
        const chart = window.chart
        const exec = chart.ww.exec.bind(chart.ww)
        const calls = []
        chart.ww.exec = (type, data) => {
            calls.push(type)
            if (calls.length === 1) return Promise.reject(new Error('failed tick'))
            return exec(type, data)
        }
        const rows = window.sampleRows(84)
        await chart.updateCandle(rows[80]).catch(() => {})
        await chart.batch(b => b.updateCandle(rows[81]))
        await Promise.all([chart.se.updateData(), chart.se.updateData()])
        await chart.batch(b => b.updateCandle(rows[82]))
        await chart.updateCandle(rows[82])
        chart.hub.mainOv.data[4][5]++
        await chart.batch(b => b.updateCandle(rows[83]))
        chart.destroy()
        return calls
    })
    const full = ['upload-data', 'exec-all-scripts']
    assert.deepEqual(calls, ['update-data', ...full, 'update-data', 'update-data', ...full,
        'update-data', 'update-data', ...full])
})

test('recalculates batches after historical edits, script changes or a stale worker', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        window.createChart()
        const chart = window.chart
        await chart.setSeries(window.sampleRows(1500))
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            calls.push(type)
            return exec(type, data)
        }
        const append = () => chart.batch(b => b.updateCandle([chart.hub.mainOv.data.at(-1)[0] + 60000, 1, 2, 0, 1, 1]))
        chart.hub.mainOv.data[4][4]++
        await append()
        const corrected = window.indicator().data[4][1]
        chart.hub.panes()[0].scripts[0].props.length = 3
        await append()
        const shorter = window.indicator().data[4][1]
        // Bypass the client's revision counter. Only the worker sees this replacement.
        chart.ww.worker.postMessage({ type: 'upload-data', id: 'foreign', data: {
            meta: { tf: 60000, range: [] }, dss: { ohlcv: window.sampleRows(1502) }
        } })
        await append()
        await append()
        const rows = chart.hub.mainOv.data
        const avg = from => rows.slice(from, 5).reduce((sum, row) => sum + row[4], 0) / (5 - from)
        const output = window.indicator().data
        chart.destroy()
        return { calls, corrected, shorter, expected: [avg(0), avg(2)], last: output.at(-1), row: rows.at(-1) }
    })
    assert.deepEqual(result.calls, ['update-data', 'upload-data', 'exec-all-scripts', 'upload-data', 'exec-all-scripts',
        'update-data', 'upload-data', 'exec-all-scripts', 'update-data'])
    assert.deepEqual([result.corrected, result.shorter], result.expected)
    assert.deepEqual(result.last, [result.row[0], 1])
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

test('indicator edits transfer only changed rows and keep other scripts live', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const first = chart.hub.panes()[0].scripts[0].uuid
        const output = id => chart.hub.allOverlays().find(ov => ov.prod === id)
        const original = output(first)
        const rows = original.data
        const uuid = original.uuid
        const transfers = []
        const receive = chart.ww.onmessage.bind(chart.ww)
        chart.ww.onmessage = event => {
            const { type, data } = event.data
            if (type === 'overlay-data') {
                transfers.push(data.flatMap(p => p.overlays).map(ov => ov.data !== null))
            }
            receive(event)
        }
        const second = await chart.addIndicator(0, { type: 'SMA', props: { length: 10 } })
        const overlay = await chart.addOverlay(0, { type: 'Spline', data: [] })
        const last = chart.hub.mainOv.data.at(-1)
        await Promise.all([
            chart.updateIndicator(0, second, { props: { color: '#123456' } }),
            chart.updateIndicator(0, second, { props: { length: 3 } }),
            chart.updateCandle([last[0], 101, 135, 95, 120, 4000])
        ])
        const same = output(first).data === rows && output(first).uuid === uuid
        const actual = [output(first).data.at(-1)[1], output(second).data.at(-1)[1]]
        const expected = [5, 3].map(n =>
            chart.hub.mainOv.data.slice(-n).reduce((sum, row) => sum + row[4], 0) / n)
        const color = output(second).props.color
        await chart.removeOverlay(0, overlay)
        const kept = output(second).data
        await chart.removeIndicator(0, first)
        await chart.updateCandle([last[0] + 60000, 101, 135, 95, 121, 4000])
        const live = kept === output(second).data && kept.length === 81 && !output(first)
        await chart.removeIndicator(0, second)
        await chart.updateCandle([last[0] + 120000, 101, 135, 95, 122, 4000])
        const restored = await chart.addIndicator(0, { type: 'SMA', props: { length: 3 } })
        const value = output(restored).data.at(-1)[1]
        chart.destroy()
        return { transfers, same, actual, expected, color, live, value }
    })
    assert.deepEqual(result.transfers, [
        [false, true], [false, false], [false, true], [false, true],
        [false, false], [false], [], [true]
    ])
    assert.equal(result.same, true)
    assert.deepEqual(result.actual, result.expected)
    assert.equal(result.color, '#123456')
    assert.equal(result.live, true)
    assert.equal(result.value, 121)
})

test('a custom script overriding a built-in always recalculates and recovers after failure', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            scripts: [{ code: `
                // Navy ~ 0.2-lite
                [INDICATOR name=SMA, version=1.0.0]
                [UPDATE]
                if ($props.fail) throw new Error('test failure')
                Spline(close[0] * 2)
            ` }],
            data: { panes: [{
                overlays: [{ type: 'Candles', data: window.sampleRows() }],
                scripts: [{ type: 'SMA' }]
            }] }
        })
        await Promise.resolve()
        await chart.comp.getChart().whenReady()
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            calls.push(type)
            return exec(type, data)
        }
        chart.colors = {}
        await chart.exportState()
        const remount = calls.slice()
        const previous = chart.hub.allOverlays().find(ov => ov.prod).data
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        const replaced = previous !== chart.hub.allOverlays().find(ov => ov.prod).data
        const failure = await chart.updateIndicator(0, 0, { props: { fail: true } })
            .catch(error => error.message)
        await chart.updateIndicator(0, 0, { props: { fail: false } })
        const value = chart.hub.allOverlays().find(ov => ov.prod).data.at(-1)[1]
        const expected = chart.hub.mainOv.data.at(-1)[4] * 2
        chart.destroy()
        return { remount, replaced, failure, value, expected }
    })
    assert.deepEqual(result.remount, ['upload-data', 'exec-all-scripts'])
    assert.equal(result.replaced, true)
    assert.equal(result.failure, 'test failure')
    assert.equal(result.value, result.expected)
})

test('destroy rejects an in-flight selective run and the next queued edit', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const outcome = await page.evaluate(async () => {
        const chart = window.chart
        const exec = chart.ww.exec.bind(chart.ww)
        let command
        chart.ww.exec = (type, data) => {
            command = type
            const sent = exec(type, data)
            chart.destroy()
            return sent
        }
        const edits = [6, 7].map(length =>
            chart.updateIndicator(0, 0, { props: { length } }).catch(error => error.name))
        const errors = await Promise.all(edits)
        return { command, errors }
    })
    assert.deepEqual(outcome, { command: 'edit-scripts', errors: ['AbortError', 'AbortError'] })
})

test('a tick sent during a selective run reaches both the new and retained environments', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const rows = window.sampleRows(10000)
        await chart.setSeries(rows)
        const exec = chart.ww.exec.bind(chart.ww)
        let tick
        chart.ww.exec = (type, data) => {
            const sent = exec(type, data)
            if (type === 'edit-scripts') {
                chart.hub.mainOv.data.at(-1)[4] += 10
                tick = chart.se.updateData()
            }
            return sent
        }
        await chart.addIndicator(0, { type: 'SMA', props: { length: 3 } })
        await tick
        const actual = chart.hub.allOverlays().filter(ov => ov.prod).map(ov => ov.data.at(-1)[1])
        const expected = [5, 3].map(n =>
            chart.hub.mainOv.data.slice(-n).reduce((sum, row) => sum + row[4], 0) / n)
        chart.destroy()
        return { sent: !!tick, actual, expected }
    })
    assert.equal(result.sent, true)
    assert.deepEqual(result.actual, result.expected)
})

test('post-tick edits match a full run through repeated revisions, gaps and precision changes', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const data = window.sampleRows(140)
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            data: { panes: [{
                overlays: [{ type: 'Candles', data }],
                scripts: ['SMA', 'EMA', 'VWMA', 'Stoch', 'SAR', 'Ichimoku'].map(type => ({ type }))
            }] }
        })
        await Promise.resolve()
        await chart.comp.getChart().whenReady()
        const outputs = () => chart.hub.allOverlays().filter(o => o.prod)
        const capture = () => outputs().map(o => [o.name, o.settings.precision, o.data])
        const kept = outputs()[1].data
        let time = data.at(-1)[0]
        for (let i = 0; i < 50; i++) {
            if (i % 5 === 0) time += i === 25 ? 900000 : 60000
            await chart.updateCandle([time, 110, 150 + i, 80 - i, 99 + i, 4000 + i])
            if (i === 17) await chart.updateIndicator(0, 0, { props: { length: 40 } })
        }
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        const same = kept === outputs()[1].data
        const live = structuredClone(capture())
        await chart.se.uploadData()
        await chart.se.execScripts()
        const full = structuredClone(capture())
        await chart.updateCandle([time, 110, 200, 30, 147.125, 5000])
        await chart.updateIndicator(0, 0, { props: { length: 8 } })
        const precision = outputs()[1].settings.precision
        chart.destroy()
        return { same, live, full, precision }
    })
    assert.equal(result.same, true)
    assert.deepEqual(result.live, result.full)
    assert.equal(result.precision, 3)
})

test('the worker refuses stale revisions and changed history before reusing a script', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            commands.push(type)
            return exec(type, data)
        }
        // Bypass the client counter so only the worker knows its state changed.
        chart.ww.worker.postMessage({
            type: 'send-meta-info', id: 'outside', data: { tf: 300000, range: [...chart.range] }
        })
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        const rows = chart.hub.mainOv.data
        rows[20][4]++
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        const actual = window.indicator().data[20][1]
        const expected = rows.slice(16, 21).reduce((sum, row) => sum + row[4], 0) / 5
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        chart.destroy()
        return { commands, actual, expected }
    })
    const retry = ['edit-scripts', 'upload-data', 'exec-all-scripts']
    assert.deepEqual(result.commands, [...retry, ...retry, 'edit-scripts'])
    assert.equal(result.actual, result.expected)
})

for (const change of ['hidden pane', 'filtered overlay', 'copied array']) {
    test(`rebuilds indicator rows after ticks with a ${change}`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(() => window.createChart())
        await waitForChart(page)
        const result = await page.evaluate(async change => {
            const chart = window.chart
            await chart.addPane()
            const id = await chart.addIndicator(1, { type: 'RSI' })
            const output = () => chart.hub.allOverlays().find(ov => ov.prod === id)
            const panes = chart.data.panes
            const pane = panes[1]
            if (change === 'hidden pane') {
                panes.pop()
                chart.update('layout')
            } else if (change === 'filtered overlay') {
                pane.overlays = pane.overlays.filter(ov => !ov.prod)
            } else {
                output().data = output().data.slice()
            }
            const ticks = window.sampleRows(86).slice(80)
            for (const tick of ticks.slice(0, 5)) await chart.updateCandle(tick)
            if (change === 'hidden pane') panes.push(pane)
            await chart.addOverlay(0, { type: 'Spline', data: [] })
            const length = output().data.length
            await chart.updateCandle(ticks[5])
            const live = structuredClone(output().data)
            await chart.se.uploadAndExec()
            const full = output().data
            chart.destroy()
            return { length, live, full }
        }, change)
        assert.equal(result.length, 85)
        assert.equal(result.live.length, 86)
        assert.deepEqual(result.live, result.full)
    })
}

test('selective edits respect execOrder within each pane', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const first = chart.data.panes[0].scripts[0].uuid
        const add = (pane, execOrder) => chart.addIndicator(pane, { type: 'SMA', settings: { execOrder } })
        const second = await add(0, 3)
        await chart.addPane()
        const third = await add(1, 4)
        const fourth = await add(1, 2)
        const rows = chart.hub.allOverlays().find(ov => ov.prod === fourth).data
        await chart.updateIndicator(0, first, { settings: { execOrder: 5 } })
        const order = chart.data.panes.map(p => p.overlays.filter(o => o.prod).map(o => o.prod))
        const retained = chart.hub.allOverlays().find(ov => ov.prod === fourth).data === rows
        chart.destroy()
        return { order, expected: [[second, first], [fourth, third]], retained }
    })
    assert.deepEqual(result.order, result.expected)
    assert.equal(result.retained, true)
})

test('remounts and imports verify history after ticks and refresh generated IDs', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            calls.push([type, data.history?.values.length, data.keep?.length])
            return exec(type, data)
        }
        const ids = [window.indicator().uuid]
        const values = []
        const capture = () => {
            ids.push(window.indicator().uuid)
            values.push([window.indicator().data.at(-1)[1], window.expectedSma()])
        }
        const rows = window.sampleRows(82)
        await chart.updateCandle(rows[80])
        chart.colors = { candleUp: '#00ff00' }
        const state = await chart.exportState()
        capture()
        await chart.importState(state)
        capture()
        await chart.importState(await chart.exportState({ includeData: true }))
        capture()
        await chart.updateCandle(rows[81])
        const last = window.indicator().data.at(-1)[1]
        const expected = window.expectedSma()
        chart.destroy()
        return { calls, ids, values, last, expected }
    })
    const tick = ['update-data', undefined, undefined]
    const verify = ['update-data', 81 * 6, 1]
    assert.deepEqual(result.calls, [tick, verify, verify, verify, tick])
    assert.equal(new Set(result.ids).size, 4)
    for (const [actual, expected] of result.values) assert.equal(actual, expected)
    assert.equal(result.last, result.expected)
})

test('remount falls back when a tick missed an output or a definition changed', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const results = await page.evaluate(async () => {
        const chart = window.chart
        const second = await chart.addPane()
        await chart.addIndicator(second, { type: 'SMA', props: { length: 5 } })
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        const results = {}
        const remount = async name => {
            calls.length = 0
            chart.showLogo = !chart.showLogo
            await chart.exportState()
            results[name] = calls.slice()
        }
        const pane = chart.data.panes.pop()
        await chart.updateCandle(window.sampleRows(81)[80])
        chart.data.panes.push(pane)
        await remount('detached during tick')
        const output = window.indicator()
        output.data = output.data.slice()
        await remount('replaced rows')
        const pending = chart.se.updateData()
        await remount('tick in flight')
        await pending
        const state = await chart.exportState()
        delete state.panes[0].scripts[0].props.length
        calls.length = 0
        await chart.importState(state)
        results['default length'] = calls.slice()
        await chart.addIndicator(0, { type: 'MFI' })
        await remount('MFI')
        chart.destroy()
        return results
    })
    for (const [name, calls] of Object.entries(results)) {
        assert.deepEqual(calls, ['upload-data', 'exec-all-scripts'], name)
    }
})

for (const mode of ['fresh', 'reused', 'refused', 'superseded']) {
    test(`a presentation batch preserves indicator results after a ${mode} data assignment`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(() => window.createChart())
        await waitForChart(page)
        const result = await page.evaluate(async mode => {
            const chart = window.chart
            const pane = chart.hub.panes()[0]
            const data = rows => ({ panes: [{
                uuid: pane.uuid,
                overlays: [{ type: 'Candles', main: true, data: rows }],
                scripts: [{ uuid: pane.scripts[0].uuid, type: 'SMA', props: { length: 5 } }]
            }] })
            const calls = []
            const exec = chart.ww.exec.bind(chart.ww)
            chart.ww.exec = (type, input) => {
                calls.push(type)
                return exec(type, input)
            }
            const rows = window.sampleRows(82)
            if (mode === 'reused') {
                const current = chart.data
                chart.hub.mainOv.data.push(...rows.slice(-2))
                chart.data = current
                await chart.batch(b => b.updateOverlay(0, 0, { settings: { showLegend: false } }))
            } else {
                if (mode === 'refused') rows[4][4]++
                chart.data = data(rows.slice(0, 81))
                if (mode === 'superseded') chart.data = data(rows)
                await chart.batch(b => b.updatePane(0, { settings: { height: 2 } }))
            }
            do {
                await new Promise(resolve => setTimeout(resolve, 0))
            } while (Object.keys(chart.ww.tasks).length)
            const actual = window.indicator()?.data
            const expected = chart.hub.mainOv.data.map(([time], i, input) => [time, i < 4 ? NaN :
                input.slice(i - 4, i + 1).reduce((sum, row) => sum + row[4], 0) / 5])
            chart.destroy()
            return { calls, actual, expected }
        }, mode)
        assert.deepEqual(result.actual, result.expected)
        assert.equal(result.actual.length, mode === 'reused' || mode === 'superseded' ? 82 : 81)
        assert.equal(result.calls[0], 'update-data')
        if (mode === 'refused') assert.deepEqual(result.calls, ['update-data', 'upload-data', 'exec-all-scripts'])
    })
}

test('a verified refresh restores caller-edited indicator values in independent rows', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const rows = window.sampleRows(1500)
        await chart.setSeries(rows)
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        const original = window.indicator().data[50]
        const expected = original[1]
        original[1] *= 2
        await chart.setSeries(rows)
        const restored = window.indicator().data[50]
        const value = restored[1]
        restored[1] *= 2
        await chart.batch(b => b.updateCandle(rows.at(-1)))
        const current = window.indicator().data[50]
        const independent = original !== restored && restored !== current
        chart.destroy()
        return { calls, independent, expected, values: [original[1], value, restored[1], current[1]] }
    })
    assert.deepEqual(result.calls, ['update-data', 'update-data'])
    assert.ok(result.independent)
    assert.deepEqual(result.values, [result.expected * 2, result.expected, result.expected * 2, result.expected])
})

test('a script reorder during history upload cannot leave the wrong drawing order', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const pane = chart.hub.panes()[0]
        const scripts = [
            { uuid: 'first', type: 'SMA', props: { length: 5 } },
            { uuid: 'second', type: 'EMA' }
        ]
        const data = { panes: [
            { uuid: pane.uuid, overlays: [{ type: 'Candles', main: true, data: window.sampleRows() }], scripts },
            { uuid: 'other', overlays: [], scripts: [{ uuid: 'third', type: 'RSI' }] }
        ] }
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            const pending = exec(type, input)
            if (type === 'upload-data') {
                scripts.reverse()
                chart.ww.exec = exec
            }
            return pending
        }
        const assign = async () => {
            chart.data = data
            do {
                await new Promise(resolve => setTimeout(resolve, 0))
            } while (Object.keys(chart.ww.tasks).length)
            return chart.hub.allOverlays().filter(ov => ov.prod).map(ov => ov.prod)
        }
        const during = await assign()
        scripts.reverse()
        const restored = await assign()
        chart.destroy()
        return { during, restored }
    })
    assert.deepEqual(result.during, ['second', 'first', 'third'])
    assert.deepEqual(result.restored, ['first', 'second', 'third'])
})

test('restored indicator settings allow selective edits and invalidate only their own script', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const second = await chart.addIndicator(0, { type: 'RSI' })
        const state = await chart.exportState()
        state.panes[0].scripts[0].settings.indicatorProps = { length: 5 }
        await chart.importState(JSON.parse(JSON.stringify(state)))
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            commands.push([type, data.keep])
            return exec(type, data)
        }
        const first = chart.data.panes[0].scripts[0].uuid
        const ticks = window.sampleRows(82)
        await chart.updateCandle(ticks[80])
        const pane = await chart.addPane()
        await chart.removePane(pane)
        await chart.updateIndicator(0, first, { settings: { indicatorProps: { length: 9 } } })
        await chart.updateCandle(ticks[81])
        const snapshot = () => structuredClone(chart.hub.allOverlays().filter(o => o.prod)
            .map(o => [o.name, o.props, o.settings, o.data]))
        const live = snapshot()
        chart.ww.exec = exec
        await chart.se.uploadAndExec()
        const full = snapshot()
        chart.destroy()
        return { first, second, commands, live, full }
    })
    const both = [result.first, result.second]
    assert.deepEqual(result.commands, [
        ['update-data', undefined], ['edit-scripts', both], ['edit-scripts', both],
        ['edit-scripts', [result.second]], ['update-data', undefined]
    ])
    assert.deepEqual(result.live, result.full)
})

test('restored indicatorProps allow verified data assignments and colour changes', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const state = await chart.exportState()
        state.panes[0].scripts[0].settings.indicatorProps = { length: 5 }
        await chart.importState(JSON.parse(JSON.stringify(state)))
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push([type, input.history?.values.length, input.keep?.length])
            return exec(type, input)
        }
        const pane = chart.data.panes[0]
        chart.data = { panes: [{
            uuid: pane.uuid,
            overlays: [{ type: 'Candles', main: true, data: window.sampleRows(81) }],
            scripts: structuredClone(pane.scripts)
        }] }
        do {
            await new Promise(resolve => setTimeout(resolve, 0))
        } while (Object.keys(chart.ww.tasks).length)
        const assigned = window.indicator().data.at(-1)[1]
        chart.colors = { candleUp: '#00ff00' }
        await chart.exportState()
        const restored = window.indicator().data.at(-1)[1]
        const expected = window.expectedSma()
        chart.destroy()
        return { calls, assigned, restored, expected }
    })
    const verify = ['update-data', 81 * 6, 1]
    assert.deepEqual(result.calls, [verify, verify])
    assert.equal(result.assigned, result.expected)
    assert.equal(result.restored, result.expected)
})

test('indicator edits preserve lookback errors and refresh the worker dataset size', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows(360)
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            data: { panes: [{
                overlays: [{ type: 'Candles', data: rows.slice(0, 100) }],
                scripts: [{ type: 'MOM', props: { length: 9 } }, { type: 'ATR' }]
            }] }
        })
        await chart.exportState()
        const exec = chart.ww.exec.bind(chart.ww)
        const commands = []
        chart.ww.exec = (type, data) => {
            if (type !== 'update-data') commands.push(type)
            return exec(type, data)
        }
        for (const row of rows.slice(100)) await chart.updateCandle(row)
        const edit = length => chart.updateIndicator(0, 0, { props: { length } })
        await edit(50)
        const size = chart.se.state.data_size
        const failure = await edit(12.5).catch(error => error.name)
        await edit('9')
        await edit('100')
        const momentum = chart.hub.allOverlays().find(o => o.prod).data.at(-1)[1]
        await edit(10)
        await edit(12)
        chart.destroy()
        return { commands, size, failure, momentum }
    })
    assert.equal(result.size, 0.02)
    assert.equal(result.failure, 'RangeError')
    assert.equal(result.momentum, 100)
    assert.deepEqual(result.commands, [
        'edit-scripts', ...Array(4).fill(['upload-data', 'exec-all-scripts']).flat(), 'edit-scripts'
    ])
})

test('fractional multipliers stay selective while untyped Stoch periods require integers', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const bb = await chart.addIndicator(0, { type: 'BB' })
        const stoch = await chart.addIndicator(0, { type: 'Stoch' })
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            commands.push(type)
            return exec(type, data)
        }
        await chart.updateIndicator(0, bb, { props: { stddev: 1.75 } })
        await chart.updateIndicator(0, stoch, { props: { paramK: '9' } })
        await chart.updateIndicator(0, stoch, { props: { paramK: 9 } })
        await chart.updateIndicator(0, bb, { props: { stddev: 2.5 } })
        chart.destroy()
        return commands
    })
    assert.deepEqual(result, [
        'edit-scripts', 'upload-data', 'exec-all-scripts', 'upload-data', 'exec-all-scripts', 'edit-scripts'
    ])
})

test('a tail refresh publishes dataset size before resolving and respects shorter histories', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows(360)
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            data: { panes: [{
                overlays: [{ type: 'Candles', data: rows.slice(0, 120) }],
                scripts: [{ type: 'MOM', props: { length: 9 } }]
            }] }
        })
        await chart.updateIndicator(0, 0, { props: { length: 100 } })
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            commands.push(type)
            return exec(type, input)
        }
        await chart.setSeries(rows)
        const size = chart.se.state.data_size
        await chart.setSeries(rows.slice(0, 40))
        await chart.setSeries(rows.slice(0, 130))
        const momentum = chart.hub.allOverlays().find(o => o.prod).data.at(-1)[1]
        chart.destroy()
        return { commands, size, momentum }
    })
    assert.equal(result.size, 0.02)
    assert.equal(result.momentum, 100)
    assert.deepEqual(result.commands, [
        'update-data', 'upload-data', 'exec-all-scripts', 'upload-data', 'exec-all-scripts'
    ])
})

test('structural batches recalculate only changed scripts and return independent rows', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        await chart.setSeries(window.sampleRows(1500))
        const second = await chart.addIndicator(0, { type: 'RSI' })
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        const outputs = () => chart.hub.allOverlays().filter(ov => ov.prod)
        const capture = () => structuredClone(outputs().map(ov => [ov.type, ov.name, ov.props, ov.settings, ov.data]))
        const steps = []
        async function step(callback) {
            // Edit an old row to prove that retained output comes from the worker.
            const before = outputs().map(ov => [ov.uuid, ov.data[50]])
            for (const [, row] of before) row[1] = -1e6
            calls.length = 0
            const id = await chart.batch(callback)
            const commands = calls.slice()
            const fresh = outputs().every(ov => !before.some(([uuid, row]) => uuid === ov.uuid || row === ov.data[50]))
            const actual = capture()
            await chart.se.uploadData()
            await chart.se.execScripts()
            const expected = capture()
            // The direct commands above cannot prepare the next reuse.
            await chart.setSeries(chart.hub.mainOv.data.map(row => row.slice()))
            steps.push({ commands, fresh, actual, expected })
            return id
        }
        const pane = await step(b => {
            const pane = b.addPane()
            b.addOverlay(pane, { type: 'Spline', data: [[chart.hub.mainOv.data[0][0], 1]] })
            return pane
        })
        await step(b => b.updateIndicator(0, 0, { props: { length: 12 } }))
        const third = await step(b => b.addIndicator(pane, { type: 'MACD' }))
        await step(b => b.updateIndicator(0, second, { props: { color: '#123456' } }))
        await step(b => { b.addPane(); b.removeIndicator(pane, third) })
        await step(b => b.removePane(1))
        const unchanged = await step(b => { b.addOverlay(0, { type: 'Spline', data: [] }) }).then(() => steps.pop())
        chart.destroy()
        return { steps, unchanged }
    })
    for (const { commands, fresh, actual, expected } of result.steps) {
        assert.deepEqual(commands, ['edit-scripts'])
        assert.equal(fresh, true)
        assert.deepEqual(actual, expected)
    }
    // Presentation additions keep using the cheaper candle tail comparison.
    assert.deepEqual(result.unchanged.commands, ['update-data'])
    assert.deepEqual(result.unchanged.actual, result.unchanged.expected)
})

test('structural batches fall back when candles, sources or scripts are not verified', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const rows = window.sampleRows(90)
        await chart.setSeries(rows.slice(0, 80))
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        const steps = []
        const sma = () => window.expectedSma()
        async function step(callback, expected = sma) {
            calls.length = 0
            await chart.batch(callback)
            steps.push({ commands: calls.slice(), actual: window.indicator().data.at(-1)[1], expected: expected() })
        }
        await step(b => { b.addPane(); b.updateCandle(rows[80]) })
        await step(b => { b.addPane(); b.setSeries(rows.slice(0, 82)) })
        await step(b => { b.addPane(); b.prependSeries([[rows[0][0] - 60000, 1, 2, 0, 1, 1]]) })
        await step(b => { b.addPane(); b.updateOverlay(0, 0, { type: 'CandlesPlus' }) })
        await step(b => {
            const pane = b.addPane()
            b.addOverlay(pane, { type: 'Candles', main: true, data: rows.slice(0, 60) })
        })
        // An in-place correction only shows up when the worker compares rows.
        chart.hub.mainOv.data.at(-3)[4] += 7
        await step(b => { b.addPane() })
        // MFI is outside the reviewed list.
        await step(b => { b.addIndicator(0, { type: 'MFI' }) })
        await step(b => { b.addPane() })
        chart.destroy()
        return steps
    })
    const full = ['upload-data', 'exec-all-scripts']
    assert.deepEqual(result.map(x => x.commands), [full, full, full, full, full, ['edit-scripts', ...full], full, full])
    for (const { actual, expected } of result) assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ${expected}`)
})

test('structural batches with a custom script always recalculate', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            scripts: [{ code: `
                // Navy ~ 0.2-lite
                [INDICATOR name=SMA, version=1.0.0]
                [UPDATE]
                Spline(close[0] * 2)
            ` }],
            data: { panes: [{
                overlays: [{ type: 'Candles', data: window.sampleRows() }],
                scripts: [{ type: 'SMA' }, { type: 'EMA' }]
            }] }
        })
        await chart.exportState()
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            calls.push(type)
            return exec(type, input)
        }
        await chart.batch(b => { b.addPane() })
        await chart.batch(b => b.updateIndicator(0, 1, { props: { length: 4 } }))
        const value = chart.hub.allOverlays().find(ov => ov.prod).data.at(-1)[1]
        const close = chart.hub.mainOv.data.at(-1)[4]
        chart.destroy()
        return { calls, value, close }
    })
    const full = ['upload-data', 'exec-all-scripts']
    assert.deepEqual(result.calls, [...full, ...full])
    assert.equal(result.value, result.close * 2)
})

test('structural batches keep ticks, promise order and cancellation while the worker is busy', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        await chart.setSeries(window.sampleRows(10000))
        const exec = chart.ww.exec.bind(chart.ww)
        let tick
        chart.ww.exec = (type, input) => {
            const sent = exec(type, input)
            if (type === 'edit-scripts' && !tick) {
                chart.hub.mainOv.data.at(-1)[4] += 10
                tick = chart.se.updateData()
            }
            return sent
        }
        const order = []
        const mark = name => () => order.push(name)
        const outer = chart.batch(b => {
            void chart.batch(inner => { inner.addPane() }).then(mark('nested'))
            b.addIndicator(b.addPane(), { type: 'SMA', props: { length: 3 } })
        }).then(mark('outer'))
        const last = window.sampleRows(10001).at(-1)
        const queued = chart.updateCandle(last).then(mark('candle'))
        await Promise.all([outer, queued])
        // The nested batch joined the queue when the outer callback ran.
        await chart.updateCandle(last).then(mark('repeat'))
        await tick
        const actual = chart.hub.allOverlays().filter(ov => ov.prod).map(ov => ov.data.at(-1)[1])
        const expected = [5, 3].map(n =>
            chart.hub.mainOv.data.slice(-n).reduce((sum, row) => sum + row[4], 0) / n)
        let command
        chart.ww.exec = (type, input) => {
            command = type
            const sent = exec(type, input)
            chart.destroy()
            return sent
        }
        const errors = await Promise.all([0, 1].map(() =>
            chart.batch(b => { b.addPane() }).catch(error => error.name)))
        return { ticked: !!tick, order, actual, expected, command, errors }
    })
    assert.equal(result.ticked, true)
    assert.deepEqual(result.order, ['outer', 'candle', 'nested', 'repeat'])
    assert.deepEqual(result.actual, result.expected)
    assert.equal(result.command, 'edit-scripts')
    assert.deepEqual(result.errors, ['AbortError', 'AbortError'])
})

test('chained batch edits match a new chart without resetting the worker', { timeout: 60000 }, async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const types = ['ALMA', 'ATR', 'ATRp', 'BB', 'BBW', 'CCI', 'CMO', 'COG', 'DMI', 'EMA', 'HMA', 'Ichimoku', 'KC',
            'KCW', 'MACD', 'MOM', 'Ribbon', 'ROC', 'RSI', 'SAR', 'SMA', 'Stoch', 'SWMA', 'TSI', 'VWMA', 'WilliamsR']
        const rows = window.sampleRows(240)
        const second = document.createElement('div')
        document.body.append(second)
        const create = (target, id, scripts) => new NightVision(target, {
            id, width: 700, height: 300,
            data: { panes: [{ overlays: [{ type: 'Candles', data: rows.map(row => row.slice()) }], scripts }] }
        })
        const chart = create('chart', 'chained', types.map(type => ({ type, props: {} })))
        await chart.exportState()
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            commands.push(type)
            return exec(type, input)
        }
        const capture = chart => structuredClone(chart.hub.allOverlays().filter(ov => ov.prod)
            .map(ov => [ov.type, ov.name, ov.props, ov.settings, ov.data]))
        const wrong = []
        let edits = 0
        async function compare(label, scripts, actual) {
            const reference = create(second, 'reference', structuredClone(scripts.map(({ type, props }) => ({ type, props }))))
            await reference.exportState()
            if (JSON.stringify(actual) !== JSON.stringify(capture(reference))) wrong.push(label)
            reference.destroy()
        }
        const scripts = () => chart.data.panes[0].scripts
        // Each edit follows the buffers left by every earlier one.
        for (const value of [90, 7]) {
            for (let i = 0; i < types.length; i++) {
                const name = chart.scriptHub.iScripts[types[i]].propsMeta.find(prop =>
                    typeof prop.def === 'number' && /length|param|smooth|start/i.test(prop.name))?.name
                if (!name) continue
                await chart.batch(b => b.updateIndicator(0, i, { props: { [name]: value } }))
                edits++
                const script = scripts()[i]
                const own = structuredClone(chart.hub.allOverlays().filter(ov => ov.prod === script.uuid))
                await compare([script.type, value], [script], own.map(ov => [ov.type, ov.name, ov.props, ov.settings, ov.data]))
            }
            await compare(['all', value], scripts(), capture(chart))
        }
        chart.destroy()
        return { wrong, edits, commands }
    })
    assert.deepEqual(result.wrong, [])
    assert.ok(result.edits > 40, String(result.edits))
    assert.deepEqual(result.commands, Array(result.edits).fill('edit-scripts'))
})

test('batch lookback changes keep values, errors and the dataset size', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = Array.from({ length: 460 }, (_, i) => [1704067200000 + 60000 * i, i + 1, i + 2, i, i + 1, 1])
        const chart = new NightVision('chart', {
            width: 900, height: 500,
            data: { panes: [{
                overlays: [{ type: 'Candles', data: rows.slice(0, 200) }],
                scripts: [{ type: 'MOM', props: { length: '9' } }, { type: 'ATR' }]
            }] }
        })
        await chart.exportState()
        const steps = []
        for (const length of ['100', 50, 12.5, 12, 9, 100, 100.5, 10]) {
            const outcome = await chart.batch(b => b.updateIndicator(0, 0, { props: { length } }))
                .then(() => 'ok', error => error.name)
            steps.push([length, outcome, chart.hub.allOverlays().find(ov => ov.prod).data.at(-1)[1]])
        }
        for (const row of rows.slice(200)) await chart.updateCandle(row)
        const commands = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, input) => {
            commands.push(type)
            return exec(type, input)
        }
        await chart.batch(b => { b.addPane() })
        const size = chart.se.state.data_size
        chart.ww.exec = exec
        await chart.se.uploadData()
        const expected = chart.se.state.data_size
        chart.destroy()
        return { steps, commands, size, expected }
    })
    assert.deepEqual(result.steps, [
        ['100', 'ok', 100], [50, 'ok', 50], [12.5, 'RangeError', 50], [12, 'ok', 12], [9, 'ok', 9],
        [100, 'ok', 100], [100.5, 'RangeError', 100], [10, 'ok', 10]
    ])
    assert.deepEqual(result.commands, ['edit-scripts'])
    assert.ok(result.size > 0)
    assert.equal(result.size, result.expected)
})

for (const change of ['a tick', 'a queued edit', 'new chart data']) {
    test(`a batch recovering from a worker error applies ${change}`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(() => window.createChart())
        await waitForChart(page)
        const result = await page.evaluate(async change => {
            const chart = window.chart
            await chart.setSeries(window.sampleRows(6000))
            await chart.addIndicator(0, { type: 'SMA', props: { length: 7 } })
            const exec = chart.ww.exec.bind(chart.ww)
            const commands = []
            let extra
            chart.ww.exec = (type, input) => {
                commands.push(type)
                if (commands.length === 1) {
                    // An unknown type makes the selective run throw in the worker.
                    input = structuredClone(input)
                    input.panes[0].scripts[1].type = 'Missing'
                }
                const sent = exec(type, input)
                if (commands.length === 2) {
                    if (change === 'a tick') {
                        chart.hub.mainOv.data.at(-1)[4] += 10
                        extra = chart.se.updateData()
                    } else if (change === 'a queued edit') {
                        extra = chart.batch(b => b.updateIndicator(0, 0, { props: { length: 4 } }))
                    } else {
                        const panes = chart.data.panes.map(pane => ({ ...pane, overlays: pane.overlays
                            .filter(ov => !ov.prod)
                            .map(ov => ({ ...ov, data: ov.main ? window.sampleRows(5000) : ov.data })) }))
                        chart.data = { ...chart.data, panes }
                    }
                }
                return sent
            }
            await chart.batch(b => { b.addPane(); b.updateIndicator(0, 1, { props: { length: 3 } }) })
            await extra
            await chart.exportState()
            // The assignment refreshes outside the promise queue.
            const outputs = () => chart.hub.allOverlays().filter(ov => ov.prod)
            const length = chart.hub.mainOv.data.length
            for (let i = 0; i < 100 && !outputs().every(ov => ov.data.length === length); i++) {
                await new Promise(resolve => setTimeout(resolve, 20))
            }
            await chart.updateCandle([chart.hub.mainOv.data.at(-1)[0] + 60000, 100, 120, 90, 105, 1])
            const actual = structuredClone(outputs().map(ov => ov.data))
            await chart.se.uploadData()
            await chart.se.execScripts()
            const expected = structuredClone(outputs().map(ov => ov.data))
            const panes = chart.data.panes.length
            chart.destroy()
            return { commands: commands.slice(0, 3), actual, expected, panes, length }
        }, change)
        assert.equal(result.commands[0], 'edit-scripts')
        assert.equal(result.commands[1], 'upload-data')
        assert.equal(result.panes, 2)
        assert.equal(result.length, change === 'new chart data' ? 5000 : 6000)
        assert.equal(result.actual.length, 2)
        assert.deepEqual(result.actual, result.expected)
    })
}

test('edits recalculate rows written by a removed custom overlay', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const settle = async () => {
            await chart._scriptsReady
            await chart.exportState()
            for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
        }
        const first = () => chart.hub.allOverlays().find(ov => ov.prod).data[20][1]
        const expected = first()
        chart.scripts = [{ code: `// Navy ~ 0.2-lite
[OVERLAY name=RowMarker, ctx=Canvas, version=1.0.0]
draw(ctx) {
    for (const ov of $core.hub.allOverlays()) if (ov.prod && ov.data[20]) ov.data[20][1] = -55
}` }]
        await settle()
        await chart.addOverlay(0, { type: 'RowMarker', data: [] })
        await settle()
        const written = first()
        chart.scripts = []
        await settle()
        await chart.addIndicator(0, { type: 'RSI' })
        await settle()
        const edited = first()
        chart.destroy()
        return { expected, written, edited }
    })
    assert.equal(result.written, -55)
    assert.equal(result.edited, result.expected)
})
