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

for (const target of ['grid', 'botbar']) {
    test(`draws coalesced ${target} touch moves once in the first frame, even with a pending range change`, async t => {
        const page = await browser.newPage()
        t.after(() => page.close())
        await page.goto(origin + '?format=umd')
        await page.evaluate(() => window.createChart())
        await waitForChart(page)
        await page.waitForFunction(() => document.querySelector('.nvjs-grid canvas')?.style.touchAction === 'none')
        const results = await page.evaluate(async target => {
            const { chart } = window
            const canvas = document.querySelector('.nvjs-grid canvas')
            const input = document.querySelector(`.nvjs-${target} canvas`)
            const send = (type, x) => input.dispatchEvent(new PointerEvent(type, {
                bubbles: true, pointerId: 1, pointerType: 'touch', buttons: 1, clientX: x, clientY: 100
            }))
            const frame = () => new Promise(requestAnimationFrame)
            send('pointerdown', 200)
            send('pointermove', 220)
            await frame()
            await frame()

            const events = []
            chart.events.on('test:$range-update', range => {
                events.push('range')
                chart.range = range.slice()
            })
            chart.events.on('test:$cursor-update', () => events.push('cursor'))
            chart.events.on('test:$chart-pre-update', () => events.push('pre'))
            chart.events.on('test:$chart-update', () => events.push('update'))
            const ctx = canvas.getContext('2d')
            const clear = ctx.clearRect.bind(ctx)
            ctx.clearRect = (...args) => {
                events.push('draw')
                clear(...args)
            }
            const results = []
            for (const x of [240, 260]) {
                if (x === 260) chart.range = chart.range.slice()
                send('pointermove', x)
                send('pointermove', x + 5)
                await frame()
                results.push(events.splice(0))
                await frame()
                results.push(events.splice(0))
            }
            send('pointermove', 280)
            chart.destroy()
            await frame()
            results.push(events)
            return results
        }, target)
        const move = target === 'grid'
            ? ['range', 'pre', 'cursor', 'draw', 'update']
            : ['range', 'pre', 'draw', 'update']
        assert.deepEqual(results, [move, [], move, [], []])
    })
}

test('draws synced ranges together even when the peer already has a frame queued', async t => {
    const { page } = await createSyncPair(t)
    const frames = await page.evaluate(async () => {
        const { source, peer } = window.syncPair
        const frame = () => new Promise(requestAnimationFrame)
        const canvas = document.querySelector('#source .nvjs-grid canvas')
        const send = (type, x) => canvas.dispatchEvent(new PointerEvent(type, {
            bubbles: true, pointerId: 1, pointerType: 'touch', buttons: 1, clientX: x, clientY: 100
        }))
        send('pointerdown', 200)
        send('pointermove', 220)
        await frame()
        await frame()
        const draws = []
        for (const [chart, other, id] of [[source, peer, 'source'], [peer, source, 'peer']]) {
            chart.events.off('sync')
            chart.events.on('sync:$range-update', range => { other.range = range })
            const ctx = document.querySelector(`#${id} .nvjs-grid canvas`).getContext('2d')
            const clear = ctx.clearRect.bind(ctx)
            ctx.clearRect = (...args) => {
                draws.push([id, ...chart.range])
                clear(...args)
            }
        }
        const frames = []
        for (const x of [260, 310]) {
            if (x === 310) peer.range = peer.range.slice()
            send('pointermove', x)
            await frame()
            frames.push(draws.splice(0))
            await frame()
            frames.push(draws.splice(0))
        }
        return frames
    })
    for (const draws of [frames[0], frames[2]]) {
        assert.deepEqual(draws.map(draw => draw[0]).sort(), ['peer', 'source'])
        assert.deepEqual(draws[0].slice(1), draws[1].slice(1))
    }
    assert.deepEqual([frames[1], frames[3]], [[], []])
})

test('keeps grid and bottom-bar input through an immediate draw and a throwing range handler', async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(origin + '?format=umd')
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    await page.waitForFunction(() => document.querySelector('.nvjs-grid canvas')?.style.touchAction === 'none')
    const result = await page.evaluate(async () => {
        const { chart } = window
        const frame = () => new Promise(requestAnimationFrame)
        const send = (id, type, x) => {
            const target = document.querySelector(id === 1 ? '.nvjs-grid canvas' : '.nvjs-botbar canvas')
            target.dispatchEvent(new PointerEvent(type, {
                bubbles: true, pointerId: id, pointerType: 'touch', buttons: 1, clientX: x, clientY: 100
            }))
        }
        for (const id of [1, 2]) {
            send(id, 'pointerdown', 200)
            send(id, 'pointermove', 220)
        }
        await frame()
        await frame()
        const events = []
        chart.events.on('test:$chart-update', () => events.push('draw'))
        chart.events.on('test:$range-update', () => {
            events.push('range')
            if (events.length === 2) throw Error('range handler failed')
        })
        send(1, 'pointermove', 250)
        send(2, 'pointermove', 260)
        chart.events.emitSpec('chart', 'update-layout', { immediate: true })
        const immediate = events.slice()
        await frame()
        const first = events.splice(0)
        await frame()
        return [immediate, first, events]
    })
    assert.deepEqual(result, [['draw'], ['draw', 'range', 'range', 'draw'], []])
    assert.deepEqual(errors, ['range handler failed'])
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

async function createLabelChart(t, config = {}, count = 80) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 1 })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    t.after(async () => {
        await page.close()
        assert.deepEqual(errors, [])
    })
    await page.goto(origin)
    await page.waitForFunction(() => window.sampleRows)
    await page.evaluate(async ({ config, count }) => {
        const { NightVision } = await import('night-vision-ts')
        const labels = {}
        const fillText = CanvasRenderingContext2D.prototype.fillText
        // Only the crosshair labels use this text color.
        CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
            if (this.fillStyle === '#123456') labels[this.canvas.id] = text
            return fillText.call(this, text, ...args)
        }
        const rows = window.sampleRows(count)
        const line = (k, scale) => ({
            type: 'Spline', data: rows.map(row => [row[0], row[4] * k]), settings: { scale, precision: 2 }
        })
        const settings = () => ({ scales: { A: {}, B: {} }, scaleTemplate: [['B'], ['A']] })
        const chart = window.chart = new NightVision('chart', {
            id: 'labels', width: 700, height: 400, config, colors: { textHL: '#123456' },
            data: { panes: [
                { overlays: [{ type: 'Candles', main: true, data: rows, settings: { precision: 2 } }, line(0.1, 'B')], settings: settings() },
                { overlays: [line(3, 'A'), line(0.2, 'B')], settings: settings() }
            ] }
        })
        await chart.setSeries(rows)
        const events = []
        for (const name of ['$chart-pre-update', '$cursor-update', '$chart-update']) {
            chart.events.on(`test:${name}`, () => events.push(name))
        }
        // Scale prices in place and redraw without a data refresh.
        const scalePrices = k => {
            for (const pane of chart.hub.panes()) {
                for (const overlay of pane.overlays) {
                    for (const row of overlay.data) {
                        for (let i = 1; i < Math.min(row.length, 5); i++) row[i] *= k
                    }
                }
            }
            chart.update()
        }
        const readLabels = () => {
            const { cursor, layout } = chart
            const grid = layout.grids[cursor.gridId]
            const symexp = x => Math.sign(x) * (Math.exp(Math.abs(x)) - 1)
            return Object.fromEntries([['left', 'B'], ['right', 'A']].map(([side, id]) => {
                const scale = grid.scales[id]
                const value = (cursor.y - scale.B) / scale.A
                return [side, {
                    drawn: labels[`labels-sb-canvas-${cursor.gridId}-${side}`],
                    axis: (scale.scaleSpecs.log ? symexp(value) : value).toFixed(scale.prec)
                }]
            }))
        }
        // Everything a price update must leave alone.
        const selection = () => {
            const { x, y, pointerX, ti, time, locked, visible, values } = chart.cursor
            return { x, y, pointerX, ti, time, locked, visible, row: values[0][0][0] }
        }
        const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const addResult = () => {
            const [pane] = chart.hub.panes()
            const data = chart.hub.mainOv.data.map(row => [row[0], row[4] * 4])
            chart.se.onOverlayData([{ uuid: pane.uuid, overlays: [
                { uuid: 'result', prod: 'script', name: 'Result', type: 'Spline', data, settings: { precision: 2 }, props: {} }
            ] }])
        }
        window.labelTest = { events, scalePrices, readLabels, labels, selection, frame, addResult }
    }, { config, count })
    await page.waitForFunction(() =>
        document.querySelectorAll('.nvjs-grid canvas').length > 0 &&
        [...document.querySelectorAll('.nvjs-grid')].every(grid => grid.querySelector('canvas')?.style.touchAction === 'none'))
    const hover = async (pane, x = 317) => {
        const point = await page.evaluate(({ pane, x }) => {
            const box = document.querySelectorAll('.nvjs-grid')[pane].getBoundingClientRect()
            return [box.x + x, box.y + Math.floor(box.height / 2)]
        }, { pane, x })
        await page.mouse.move(...point)
        await page.waitForFunction(pane => window.chart.cursor.visible && window.chart.cursor.gridId === pane &&
            window.labelTest.labels[`labels-sb-canvas-${pane}-right`], pane)
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        return point
    }
    return { page, hover }
}

for (const pane of [0, 1]) {
    test(`keeps the price labels of pane ${pane} on the axis when a redraw changes the scale`, async t => {
        const { page, hover } = await createLabelChart(t)
        await hover(pane)
        const results = await page.evaluate(async () => {
            const { chart, labelTest: { events, scalePrices, readLabels } } = window
            const results = []
            const redraw = async change => {
                const before = readLabels()
                events.length = 0
                // The chart notifies synchronously, so the labels belong to the same frame.
                const drawn = new Promise(resolve => {
                    chart.events.on('frame:$chart-update', () => {
                        chart.events.off('frame', '$chart-update')
                        resolve(readLabels())
                    })
                })
                change()
                const after = await drawn
                results.push({ before, after, events: [...events] })
            }
            await redraw(() => scalePrices(1.5))
            await redraw(() => {
                const { gridId } = chart.cursor
                for (const scaleId of ['A', 'B']) {
                    const { $hi, $lo } = chart.layout.grids[gridId].scales[scaleId]
                    chart.events.emit('sidebar-transform', {
                        gridId, scaleId, zoom: 0.5, auto: false, range: [$hi * 1.5, $lo], updateLayout: true
                    })
                }
            })
            await redraw(() => {
                for (const pane of chart.data.panes) {
                    for (const scale of Object.values(pane.settings.scales)) scale.log = true
                }
                chart.update()
            })
            return results
        })
        for (const { before, after, events } of results) {
            for (const side of ['left', 'right']) {
                assert.equal(after[side].drawn, after[side].axis)
                assert.notEqual(after[side].drawn, before[side].drawn)
            }
            // The selected candle stays the same, so apps get no cursor event.
            assert.deepEqual(events, ['$chart-pre-update', '$chart-update'])
        }
    })
}

test('a redraw keeps a locked, hidden or delayed cursor as it was', async t => {
    const { page, hover } = await createLabelChart(t, { QUANTIZE_AFTER: 60000 })
    await hover(0)
    const result = await page.evaluate(async () => {
        const { chart, labelTest: { events, scalePrices, readLabels } } = window
        const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const position = () => {
            const { x, y, ti, time, visible } = chart.cursor
            return { x, y, ti, time, visible }
        }
        const locked = [position()]
        chart.events.emit('cursor-locked', true)
        scalePrices(1.1)
        await frame()
        locked.push(position())
        const lockedLabels = readLabels()
        chart.events.emit('cursor-locked', false)

        // The crosshair waits for the delay before it snaps to a candle.
        events.length = 0
        chart.range = chart.range.map(time => time + 90000)
        await frame()
        const silent = [...events]
        const delayed = [position()]
        scalePrices(1.1)
        await frame()
        delayed.push(position())
        return { locked, lockedLabels, silent, delayed, events }
    })
    assert.deepEqual(result.locked[1], result.locked[0])
    assert.equal(result.lockedLabels.right.drawn, result.lockedLabels.right.axis)
    assert.deepEqual(result.silent, [])
    assert.deepEqual(result.delayed[1], result.delayed[0])
    assert.deepEqual(result.events, ['$chart-pre-update', '$chart-update'])

    await page.mouse.move(980, 680)
    await page.waitForFunction(() => window.chart.cursor.visible === false)
    const hidden = await page.evaluate(async () => {
        const { chart, labelTest: { events, scalePrices } } = window
        const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        await frame()
        events.length = 0
        const values = chart.cursor.values
        scalePrices(1e9)
        await frame()
        return { events, scales: chart.cursor.scales ?? null, sameValues: chart.cursor.values === values }
    })
    assert.deepEqual(hidden, { events: ['$chart-pre-update', '$chart-update'], scales: null, sameValues: true })
})

test('a wider left sidebar keeps the selected candle and corrects the price labels', async t => {
    const { page, hover } = await createLabelChart(t, {}, 300)
    await hover(0, 330)
    const result = await page.evaluate(async () => {
        const { chart, labelTest: { events, scalePrices, readLabels, selection, frame } } = window
        const state = () => ({ sidebar: chart.layout.main.sbMax[0], selection: selection(), labels: readLabels() })
        const before = state()
        events.length = 0
        chart.hub.panes()[0].overlays[1].settings.precision = 10
        scalePrices(1.5)
        await frame()
        return { before, after: state(), events }
    })
    assert.ok(result.after.sidebar > result.before.sidebar + 20)
    assert.deepEqual(result.after.selection, result.before.selection)
    assert.deepEqual(result.events, ['$chart-pre-update', '$chart-update'])
    for (const { drawn, axis } of Object.values(result.after.labels)) assert.equal(drawn, axis)
})

test('script results leave a cursor locked by code in place', async t => {
    const { page } = await createLabelChart(t, {}, 300)
    const result = await page.evaluate(async () => {
        const { chart, labelTest: { events, readLabels, selection, frame, addResult } } = window
        chart.cursor = { visible: true, gridId: 0, x: 331, y: 100 }
        chart.events.emit('cursor-locked', true)
        await frame()
        const before = { selection: selection(), labels: readLabels() }
        events.length = 0
        addResult()
        await frame()
        return { before, after: { selection: selection(), labels: readLabels() }, events }
    })
    assert.deepEqual(result.after.selection, result.before.selection)
    assert.ok(!result.events.includes('$cursor-update'), result.events.join())
    assert.notEqual(result.after.labels.right.drawn, result.before.labels.right.drawn)
    assert.equal(result.after.labels.right.drawn, result.after.labels.right.axis)
})

for (const log of [false, true]) {
    test(`collapsing and removing the pane under the crosshair keeps finite prices on a ${log ? 'log' : 'linear'} scale`, async t => {
        const { page } = await createLabelChart(t)
        const result = await page.evaluate(async log => {
            const { chart, labelTest: { events, readLabels, selection, frame } } = window
            for (const scale of Object.values(chart.data.panes[1].settings.scales)) scale.log = log
            // Zero height counts only when another pane has a height.
            await chart.updatePane(0, { settings: { height: 1 } })
            // A real mouse leaves the pane when it collapses.
            chart.cursor = { visible: true, gridId: 1, x: 317, y: 52 }
            await frame()
            const states = []
            const record = async () => {
                await frame()
                states.push({ selection: selection(), scales: { ...chart.cursor.scales } })
            }
            events.length = 0
            await record()
            await chart.updatePane(1, { settings: { height: 0 } })
            await record()
            const collapsed = chart.layout.grids[1].height
            await chart.updatePane(1, { settings: { height: 1 } })
            await record()
            const labels = readLabels()
            await chart.updatePane(1, { settings: { height: 0 } })
            await record()
            await chart.removePane(1)
            await record()
            return { states, labels, events, collapsed }
        }, log)
        assert.equal(result.collapsed, 0)
        const [first] = result.states
        for (const { selection, scales } of result.states) {
            assert.deepEqual(selection, first.selection)
            assert.ok(Number.isFinite(scales.A) && Number.isFinite(scales.B), JSON.stringify(scales))
        }
        for (const { drawn, axis } of Object.values(result.labels)) assert.equal(drawn, axis)
        assert.ok(!result.events.includes('$cursor-update'), result.events.join())
    })
}

test('script results keep a delayed crosshair unsnapped after a silent range change', async t => {
    const { page, hover } = await createLabelChart(t, { QUANTIZE_AFTER: 60000 })
    await hover(0)
    const result = await page.evaluate(async () => {
        const { chart, labelTest: { events, readLabels, selection, frame, addResult } } = window
        events.length = 0
        chart.range = chart.range.map(time => time + 90000)
        await frame()
        const before = selection()
        addResult()
        await frame()
        return { before, after: selection(), snapped: chart.layout.main.time2x(chart.cursor.ti), labels: readLabels(), events }
    })
    assert.notEqual(result.before.x, result.snapped)
    assert.deepEqual(result.after, result.before)
    assert.ok(!result.events.includes('$cursor-update'), result.events.join())
    assert.equal(result.labels.right.drawn, result.labels.right.axis)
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

                if (indexBased) await t.test('aligns a sparse overlay after a worker tick', async () => {
                    const result = await page.evaluate(async () => {
                        const chart = window.chart
                        const rows = chart.hub.mainOv.data
                        const id = await chart.addOverlay(0, {
                            type: 'Spline', data: [0, 20, 40, 60].map(i => [rows[i][0] + 30000, 100])
                        })
                        const range = [...chart.range]
                        const timestamp = rows[47][0]
                        try {
                            chart.range = [50, 79]
                            const overlay = chart.hub.allOverlays().find(ov => ov.uuid === id)
                            let reads = 0
                            Object.defineProperty(rows[47], 0, {
                                configurable: true, get() { reads++; return timestamp }
                            })
                            overlay.data[2][0] -= 30000
                            await chart.updateCandle([...rows.at(-1)])
                            return { reads, offset: overlay.indexOffset }
                        } finally {
                            rows[47] = [timestamp, ...rows[47].slice(1)]
                            await chart.removeOverlay(0, id)
                            chart.range = range
                        }
                    })
                    assert.deepEqual(result, { reads: 0, offset: 38 })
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
                        const partial = await chart.exportState({ includeData: true })
                        const rows = partial.panes.flatMap(pane => pane.overlays).find(overlay => overlay.main).data
                        rows.at(-1).length = 3
                        const outcomes = await Promise.allSettled([
                            chart.importState({ ...state, version: 2 }),
                            chart.importState(unknownIndicator), chart.importState(unknownOverlay), chart.importState(partial)
                        ])
                        return { errors: outcomes.map(outcome => outcome.reason?.message), unchanged: chart.data === before }
                    })
                    assert.equal(result.unchanged, true)
                    assert.match(result.errors[0], /version/)
                    assert.match(result.errors[1], /Unknown indicator/)
                    assert.match(result.errors[2], /Unknown overlay/)
                    assert.match(result.errors[3], /A candle must contain/)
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

for (const indexBased of [false, true]) {
    const mode = indexBased ? 'index' : 'time'
    test(`keeps zoom through hidden and collapsed sizes in ${mode} mode`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(mode => window.createChart(mode), indexBased)
        await waitForChart(page)
        const result = await page.evaluate(async () => {
            const { chart, sampleRows } = window
            await chart.addPane({ overlays: [{ type: 'Spline', data: sampleRows() }] })
            const root = chart.root
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
            async function settle() {
                // Allow ResizeObserver, the scheduled measurement and the deferred redraw.
                for (let i = 0; i < 4; i++) await frame()
            }
            const pixels = () => [...root.querySelectorAll('.nvjs-canvas-rendrer canvas')]
                .map(canvas => canvas.toDataURL())
            await settle()
            const [left, right] = chart.range
            chart.range = [left + (right - left) * 0.05, right]
            await settle()
            const range = [...chart.range]
            const before = pixels()
            for (let i = 0; i < 5; i++) {
                root.style.display = 'none'
                await settle()
                root.style.display = ''
                await settle()
            }
            const restored = [...chart.range]
            const after = pixels()
            const samePixels = before.length === after.length &&
                before.every((value, i) => value === after[i])
            root.style.height = '0px'
            await settle()
            const flat = [...chart.range]
            root.style.height = ''
            for (const width of [480, 120, 61, 60, 30, 1, 0, 10, 60, 61, 120, 480, 900]) {
                root.style.width = width + 'px'
                await settle()
            }
            const expanded = [...chart.range]
            const space = chart.layout.main.spacex
            chart.resize(0, 500)
            await settle()
            await chart.setSeries(sampleRows(85))
            await chart.updateCandle(sampleRows(86).at(-1))
            await settle()
            const hidden = [...chart.range]
            chart.width = 700
            await settle()
            const resized = [...chart.range]
            chart.width = 0
            await settle()
            chart.resize(700, 500)
            await settle()
            return {
                range, restored, samePixels, flat, expanded, space, hidden, resized,
                final: [...chart.range], rows: chart.hub.mainOv.data.length
            }
        })
        assert.deepEqual(result.restored, result.range)
        assert.ok(result.samePixels)
        assert.deepEqual(result.flat, result.range)
        assert.deepEqual(result.expanded, result.range)
        assert.equal(result.rows, 86)
        const [left, right] = result.hidden
        assert.ok(right > left)
        assert.notDeepEqual(result.hidden, result.range)
        const scale = (result.space - 200) / result.space
        assert.deepEqual(result.resized, [right - (right - left) * scale, right])
        assert.deepEqual(result.final, result.resized)
    })
}

test('keeps ordinary resize scaling and discards a stale view after a pan or remount', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const { chart } = window
        async function resize(width) {
            chart.width = width
            for (let i = 0; i < 3; i++) await new Promise(resolve => requestAnimationFrame(resolve))
            return [...chart.range]
        }
        const actual = []
        const expected = []
        for (const width of [720, 410, 820, 1050, 700]) {
            const [left, right] = chart.range
            const space = chart.layout.main.spacex
            const scale = (space + (width - chart.width)) / space
            const first = chart.hub.mainOv.data[0][0] - 30000
            expected.push([Math.max(first, right - (right - left) * scale), right])
            actual.push(await resize(width))
        }
        chart.goto(chart.range[1] - 600000)
        const panned = [...chart.range]
        await resize(0)
        const restored = await resize(700)
        await resize(500)
        chart.timezone = 2
        await new Promise(resolve => requestAnimationFrame(resolve))
        const remounted = [...chart.range]
        await resize(0)
        return { actual, expected, panned, restored, remounted, final: await resize(500) }
    })
    assert.deepEqual(result.actual, result.expected)
    assert.deepEqual(result.restored, result.panned)
    assert.deepEqual(result.final, result.remounted)
})

test('scales animated reveals from the full plot, including edits while hidden', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const { chart, sampleRows } = window
        const root = chart.root
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
        const settle = async () => {
            for (let i = 0; i < 4; i++) await frame()
        }
        async function resize(width, animate = false) {
            root.style.transition = animate ? 'width 300ms ease' : 'none'
            root.style.width = width + 'px'
            if (animate) {
                const [transition] = root.getAnimations()
                await transition.finished
            }
            await settle()
        }
        await chart.setSeries(sampleRows(1500))
        await settle()
        const initial = [...chart.range]
        const space = chart.layout.main.spacex
        await resize(0, true)
        const collapsed = [...chart.range]
        await resize(700, true)
        const smaller = [...chart.range]
        await resize(900)
        root.style.display = 'none'
        await settle()
        root.style.width = '0px'
        root.style.display = ''
        await settle()
        await resize(899.98, true)
        const revealed = [...chart.range]
        await resize(0, true)
        await chart.setSeries(sampleRows(1510))
        await settle()
        const reset = [...chart.range]
        await resize(900)
        const replaced = [...chart.range]
        await resize(0, true)
        chart.range = [reset[1] - 100 * 60000, reset[1]]
        await chart.updateCandle(sampleRows(1511).at(-1))
        chart.scroll()
        await settle()
        const scrolled = [...chart.range]
        await resize(900, true)
        const reopened = [...chart.range]
        chart.resize(700, 500)
        chart.resize(0, 500)
        await settle()
        chart.resize(900, 500)
        await settle()
        return { initial, space, collapsed, smaller, revealed, reset, replaced,
            scrolled, reopened, batched: [...chart.range] }
    })
    const { initial, space, reset, scrolled } = result
    assert.deepEqual(result.collapsed, initial)
    const perPixel = (initial[1] - initial[0]) / space
    assert.equal(result.smaller[1], initial[1])
    assert.ok(Math.abs(result.smaller[0] - (initial[0] + 200 * perPixel)) <= perPixel / 2)
    assert.deepEqual(result.revealed, initial)
    assert.deepEqual(result.replaced, reset)
    assert.deepEqual(scrolled, [reset[1] - 99 * 60000, reset[1] + 60000])
    assert.deepEqual(result.reopened, scrolled)
    assert.deepEqual(result.batched, scrolled)
})

test('keeps a live scroll during collapse and a pending range on a height change', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const { chart, sampleRows } = window
        const settle = async () => {
            for (let i = 0; i < 4; i++) await new Promise(resolve => requestAnimationFrame(resolve))
        }
        await chart.setSeries(sampleRows(1500))
        await settle()
        const initial = [...chart.range]
        chart.resize(400, 500)
        await settle()
        await chart.updateCandle(sampleRows(1501).at(-1))
        chart.scroll()
        chart.resize(0, 500)
        await settle()
        const hidden = [...chart.range]
        chart.resize(900, 500)
        await settle()
        const opened = [...chart.range]
        chart.resize(400, 500)
        await settle()
        chart.resize(0, 500)
        chart.resize(0, 0)
        await settle()
        chart.resize(900, 500)
        await settle()
        return { initial, hidden, opened, batched: [...chart.range] }
    })
    const moved = result.initial.map(time => time + 60000)
    assert.deepEqual(result.hidden, moved)
    assert.deepEqual(result.opened, moved)
    assert.deepEqual(result.batched, moved)
})

test('uses the initial range when first shown after mounting hidden', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => {
        document.getElementById('chart').style.display = 'none'
        window.createChart()
    })
    await page.waitForFunction(() => window.chart.width === 0 && window.indicator()?.data.length)
    await page.evaluate(async () => {
        const root = window.chart.root
        root.style.width = '0px'
        root.style.display = ''
        root.getBoundingClientRect()
        root.style.transition = 'width 300ms ease'
        root.style.width = '900px'
        await root.getAnimations()[0].finished
    })
    await page.waitForFunction(() => Math.round(window.chart.width) === 900 && window.hasCandlePixels())
    const start = 1704067200000
    assert.deepEqual(await page.evaluate(() => [...window.chart.range]), [
        start + 28.5 * 60000, start + 84.5 * 60000
    ])
})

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

test('draws queued candles on the next frame by default', t => checkCandleFrames(t))

test('draws queued candles on the next frame when deferral is disabled', t => checkCandleFrames(t, false))

test('defers only superseded candle frames while a worker reply is pending', t => checkCandleFrames(t, true))

async function checkCandleFrames(t, defer) {
    const page = await openChartPage(t)
    const config = defer === undefined ? undefined : { DEFER_CANDLE_REDRAWS: defer }
    await page.evaluate(config => window.createChart(false, { config }), config)
    await waitForChart(page)
    const result = await page.evaluate(async enabled => {
        const chart = window.chart
        // MetaHub schedules one more layout after the grids mount. Let it draw
        // before taking over the frames, or it counts as a candle redraw.
        for (let idle = 0; idle < 3;) {
            await new Promise(requestAnimationFrame)
            idle = chart.meta.refreshTimer === null ? idle + 1 : 0
        }
        // Step frames independently of the real worker and its message timing.
        const frames = new Map()
        let id = 0
        window.requestAnimationFrame = callback => {
            frames.set(++id, callback)
            return id
        }
        window.cancelAnimationFrame = key => frames.delete(key)
        const frame = async () => {
            const callbacks = [...frames.values()]
            frames.clear()
            for (const callback of callbacks) callback(clock)
            await Promise.resolve()
        }
        const last = chart.hub.mainOv.data.at(-1)
        const tick = close => chart.updateCandle([last[0], 180, 210, 170, close, 1000])
        const exec = chart.ww.exec.bind(chart.ww)
        let clock = 1000
        performance.now = () => clock
        let draws = 0
        let before = 0
        chart.events.on('test:$chart-pre-update', () => before++)
        chart.events.on('test:$chart-update', () => draws++)
        const counts = {}
        // Simulate synchronous layout and canvas work independently of worker latency.
        let cost = 1
        chart.events.on('cost:update-pane', () => { clock += cost })
        chart.hub.mainOv.settings.precision = 2
        chart.update('layout', { immediate: true })
        draws = before = 0
        chart.ww.exec = async (...args) => {
            const result = await exec(...args)
            if (args[0] === 'update-data') {
                // One frame between each pair of slow replies, with a 1 ms draw.
                clock += 25
                await frame()
            }
            return result
        }
        await Promise.all(Array.from({ length: 6 }, (_, i) => tick(181 + i)))
        await frame()
        counts.cheap = [draws, before]

        cost = 35
        for (const mode of ['deadline', 'cursor', 'immediate', 'mixed', 'auto', 'invalid', 'error', 'failedTail', 'destroy']) {
            const start = clock
            chart.hub.mainOv.settings.precision = mode === 'auto' ? undefined : 2
            chart.update('layout', { immediate: true })
            draws = before = 0
            let release, started
            const gate = new Promise(resolve => { release = resolve })
            const held = new Promise(resolve => { started = resolve })
            let calls = 0
            chart.ww.exec = async (...args) => {
                if (args[0] === 'update-data' && ++calls === 2) {
                    started()
                    await gate
                    if (mode === 'error' || mode === 'failedTail') throw new Error('failed reply')
                }
                return exec(...args)
            }
            const first = tick(181)
            const rest = Promise.allSettled(mode === 'failedTail'
                ? [tick(182), chart.updateCandle([0, 1, 2, 0, 1])]
                : [tick(182), tick(183), tick(184)])
            if (mode === 'mixed') void chart.exportState()
            await first
            await held
            if (mode === 'invalid') await tick(NaN).catch(() => {})
            clock = start + 119
            await frame()
            counts[mode] = [draws]
            if (mode === 'deadline') clock++
            if (mode === 'cursor') chart.update('layout', { cursorOnly: true, layout: false })
            if (mode === 'immediate') {
                chart.update('layout', { immediate: true })
                counts[mode].push(draws)
            }
            if (mode === 'destroy') chart.destroy()
            await frame()
            counts[mode].push(draws)
            release()
            const settled = await rest
            await frame()
            counts[mode].push(draws, before, calls, settled.filter(x => x.status === 'rejected').length)
            if (mode === 'deadline') {
                const picture = window.chartPixels()
                await tick(184)
                await frame()
                counts.same = picture === window.chartPixels() && draws === 3
                if (!enabled) break
            }
        }
        return counts
    }, defer)
    if (!defer) {
        assert.deepEqual(result, { cheap: [6, 6], deadline: [1, 1, 2, 2, 4, 0], same: true })
        return
    }
    // Draws before and after the intervention and after drain, then pre-update
    // hooks, worker calls and rejections. Immediate also records the synchronous draw.
    assert.deepEqual(result, {
        deadline: [0, 1, 2, 2, 4, 0],
        cheap: [6, 6],
        same: true,
        cursor: [0, 1, 2, 2, 4, 0],
        immediate: [0, 1, 1, 2, 2, 4, 0],
        mixed: [1, 1, 2, 2, 4, 0],
        auto: [1, 1, 2, 2, 4, 0],
        invalid: [1, 1, 2, 2, 4, 0],
        error: [0, 0, 1, 1, 4, 1],
        failedTail: [0, 0, 1, 1, 2, 2],
        destroy: [0, 0, 0, 0, 2, 3]
    })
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

async function openCachePage(t, panes, { deviceScaleFactor = 1, replaceSpline = false } = {}) {
    const page = await openChartPage(t, deviceScaleFactor)
    await page.evaluate(async ({ panes, replaceSpline }) => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows()
        const line = { type: 'segment', uuid: 'a', p1: [rows[25][0], 115], p2: [rows[55][0], 165] }
        const overlay = (name, body, flags = '') => ({
            code: `// Navy ~ 0.2-lite
[OVERLAY name=${name}, ctx=Canvas, version=1.0.0${flags}]
${body}
yRange() => null
legend() => null
`
        })
        window.chart = new NightVision('chart', {
            width: 700,
            height: 440,
            config: { CANDLE_TIME: false },
            scripts: [
                // Changes its state on mousemove without asking for a redraw.
                overlay('Trail', `let points = []
draw(ctx) {
    ctx.fillStyle = '#ff00ff80'
    for (var p of points) ctx.fillRect(p[0] - 6, p[1] - 6, 12, 12)
}
mousemove(event) {
    points.push([event.layerX, event.layerY])
}`),
                overlay('Fixed', `draw(ctx) {
    ctx.fillStyle = '#00ffff40'
    ctx.fillRect(100, 0, 200, $core.layout.height)
}`, ', redrawOnCursor=false'),
                ...(replaceSpline
                    ? [overlay('Spline', `draw(ctx) {
    ctx.fillStyle = '#ff00ff80'
    ctx.fillRect(($core.cursor.x || 0) - 20, 0, 40, 300)
}`, ', redrawOnCursor=false')]
                    : [])
            ],
            data: {
                panes: panes.map(overlays => ({
                    overlays: overlays.map(([type, zIndex]) => ({
                        type,
                        data: type === 'Candles' ? rows : ['Spline', 'Area'].includes(type) ? rows.map(row => [row[0], row[4]]) : [],
                        settings: { zIndex },
                        ...(type === 'LineTool' && { dataExt: { lines: [{ ...line }] } })
                    }))
                }))
            }
        })
        await Promise.resolve()
        await window.chart.comp.getChart().whenReady()
        window.frames2 = () =>
            new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        await window.frames2()
        window.candleDraws = 0
        window.chart.events.emitSpec('grid-0', 'run-grid-task', {
            handler(layers) {
                const candles = layers.find(layer => layer.ovSrc?.type === 'Candles')
                const draw = candles.overlay.draw
                candles.overlay.draw = ctx => {
                    window.candleDraws++
                    draw(ctx)
                }
            }
        })
        window.gridPixels = () =>
            [...document.querySelectorAll('.nvjs-grid canvas')].map(canvas => canvas.toDataURL())
        // Draw every layer again and compare it with the frame built from the cache.
        window.matchesFreshDraw = async () => {
            const cached = window.gridPixels()
            const before = window.candleDraws
            document.dispatchEvent(new Event('visibilitychange'))
            window.chart.events.emitSpec('chart', 'update-crosshair')
            await window.frames2()
            const fresh = window.gridPixels()
            return window.candleDraws === before + 1 && cached.every((url, i) => url === fresh[i])
        }
    }, { panes, replaceSpline })
    // The pointer attaches after its lazy imports.
    const box = await page.locator('.nvjs-grid canvas').first().boundingBox()
    const move = async (x, y) => {
        await page.mouse.move(box.x + x, box.y + y)
        await page.evaluate(() => window.frames2())
    }
    for (let i = 0; i < 100; i++) {
        await move(350 + (i % 2), 200)
        if (await page.evaluate(() => window.chart.cursor.visible)) break
    }
    return { page, move }
}

const candlesAndLine = [['Candles', 0], ['Spline', 1], ['LineTool', 1000]]

test('reuses candle pixels under LineTool', async t => {
    const { page, move } = await openCachePage(t, [candlesAndLine, [['Candles', 0], ['LineTool', 1]]])
    await move(100, 100)
    const start = await page.evaluate(() => window.candleDraws)
    const middle = await page.evaluate(() => {
        const rows = window.chart.hub.mainOv.data
        const { main, grids } = window.chart.layout
        const scale = Object.values(grids[0].scales)[0]
        return [
            (main.time2x(rows[25][0]) + main.time2x(rows[55][0])) / 2,
            140 * scale.A + scale.B
        ]
    })
    const frames = new Set()
    for (const [x, y] of [[180, 90], middle, [middle[0], middle[1] + 50], [420, 160], [300, 40]]) {
        await move(x, y)
        frames.add(await page.evaluate(() => window.gridPixels().join()))
    }
    assert.equal(frames.size, 5)
    assert.equal(await page.evaluate(() => window.candleDraws), start)
    assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
})

for (const [name, overlays, options] of [
    ['a custom overlay', [...candlesAndLine, ['Trail', 5]]],
    ['a static custom overlay', [...candlesAndLine, ['Fixed', 5]]],
    ['a custom overlay without LineTool', [['Candles', 0], ['Trail', 5]]],
    ['a replaced bundled overlay', candlesAndLine, { replaceSpline: true }]
]) {
    test(`redraws the whole pane on cursor moves with ${name}`, async t => {
        const { page, move } = await openCachePage(t, [overlays], options)
        await move(100, 100)
        const start = await page.evaluate(() => window.candleDraws)
        for (let i = 1; i <= 4; i++) await move(100 + i * 40, 100)
        assert.equal(await page.evaluate(() => window.candleDraws), start + 4)
        assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
    })
}

for (const [name, edit] of [
    ['a close', () => { window.chart.hub.mainOv.data[40][4] = 105 }],
    ['a color', () => { window.chart.hub.mainOv.props.colorBodyUp = '#ff00ff' }],
    ['a line value', () => {
        window.chart.hub.allOverlays().find(ov => ov.type === 'Spline').data[40][1] = 90
    }],
    ['a scale', () => { Object.values(window.chart.layout.grids[0].scales)[0].B += 50 }],
    ['the visible rows', () => { window.chart.hub.mainOv.dataSubset.length = 0 }]
]) {
    test(`a cursor move under LineTool shows ${name} edited without an update`, async t => {
        const { page, move } = await openCachePage(t, [candlesAndLine])
        await move(200, 100)
        await move(240, 120)
        const start = await page.evaluate(() => window.candleDraws)
        await move(250, 125)
        assert.equal(await page.evaluate(() => window.candleDraws), start, 'cached before the edit')
        await page.evaluate(edit)
        await move(260, 130)
        assert.equal(await page.evaluate(() => window.candleDraws), start + 1)
        assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
    })
}

test('never saves the crosshair with lines drawn above it', async t => {
    const { page, move } = await openCachePage(t, [
        [['Candles', 0], ['Spline', 1100000], ['Spline', 1100001], ['LineTool', 2000000]]
    ])
    for (const [x, y] of [[200, 100], [240, 120], [420, 200]]) await move(x, y)
    assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
})

for (const [name, setup, edit] of [
    ['a color that follows the page', () => {
        window.chart.hub.allOverlays().find(ov => ov.type === 'Spline').props.color = 'currentColor'
    }, () => {
        document.querySelector('.nvjs-grid canvas').style.color = '#ff0000'
    }],
    ['a fractional average', () => {
        window.chart.hub.mainOv.props.avgVolumeSMA = 2.5
    }, () => {
        const { data, dataView } = window.chart.hub.mainOv
        data[dataView.i1 + 20][4] -= 10
    }],
    ['a self-referencing column', () => {}, () => {
        const loop = []
        loop.push(loop)
        window.chart.hub.mainOv.data[40][6] = loop
    }],
    ['a throwing column', () => {}, () => {
        Object.defineProperty(window.chart.hub.mainOv.data[40], 6, {
            get() { throw new Error('unused column') }
        })
    }]
]) {
    test(`a cursor move under LineTool draws the same as a full redraw with ${name}`, async t => {
        const { page, move } = await openCachePage(t, [candlesAndLine])
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        await page.evaluate(() => {
            const first = window.chart.hub.mainOv.data
            window.chart.range = [first[10][0], first[first.length - 5][0]]
        })
        await page.evaluate(setup)
        await page.evaluate(() => window.frames2())
        await page.evaluate(() => window.chart.events.emitSpec('grid-0', 'update-grid'))
        await move(200, 100)
        await move(240, 120)
        await page.evaluate(edit)
        const before = await page.evaluate(() => window.gridPixels().join())
        await move(260, 130)
        assert.notEqual(await page.evaluate(() => window.gridPixels().join()), before)
        assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
        assert.deepEqual(errors, [])
    })
}

for (const [name, type, relabel, edit] of [
    ['Area relabelled as Spline', 'Area', () => {
        const area = window.chart.hub.allOverlays()[1]
        area.type = 'Spline'
        area.props.back1 = '#00ff00'
    }, () => { window.chart.hub.allOverlays()[1].props.back1 = '#ff0000' }],
    ['Candles relabelled as Spline', 'Spline', () => {
        const { mainOv } = window.chart.hub
        mainOv.type = 'Spline'
        Object.assign(mainOv.props, { dataIndex: 1, lineWidth: 1, color: '#ccff00' })
    }, () => { window.chart.hub.mainOv.data[40][4] = 105 }],
    ['a type that throws', 'Spline', () => {
        Object.defineProperty(window.chart.hub.allOverlays()[1], 'type', {
            get() { throw new Error('type') }
        })
    }, () => { window.chart.hub.allOverlays()[1].data[40][1] = 90 }],
    ['a value that changes after it is read', 'Spline', () => {
        // Values: first read, then every later one.
        const values = [90, 150]
        Object.defineProperty(window.chart.hub.allOverlays()[1].data[40], 1, {
            get: () => (values.length > 1 ? values.shift() : values[0])
        })
    }, () => {}]
]) {
    test(`a cursor move under LineTool draws the same as a full redraw with ${name}`, async t => {
        const { page, move } = await openCachePage(t, [[['Candles', 0], [type, 1], ['LineTool', 1000]]])
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        await page.evaluate(() => window.chart.events.emitSpec('grid-0', 'update-grid'))
        await page.evaluate(relabel)
        await move(200, 100)
        await move(240, 120)
        await page.evaluate(edit)
        await move(260, 130)
        assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
        assert.deepEqual(errors, [])
    })
}

test('16 splines reuse the candles, and a larger pane is not copied on every move', async t => {
    const page = await openChartPage(t)
    const run = splines => page.evaluate(async splines => {
        const { NightVision } = await import('night-vision-ts')
        document.getElementById('chart').innerHTML = ''
        const data = Array.from({ length: 5003 }, (_, i) =>
            [1704067200000 + i * 60000, 100, 102, 98, 101 + Math.sin(i / 15), 100 + i % 30])
        const chart = new NightVision('chart', {
            width: 700,
            height: 440,
            data: { panes: [{ overlays: [
                { type: 'Candles', data },
                ...Array.from({ length: splines }, (_, j) =>
                    ({ type: 'Spline', data: data.map((row, i) => [row[0], 100 + Math.cos(i / 25 + j)]) })),
                { type: 'LineTool', data: [], settings: { zIndex: 1000 } }
            ] }] }
        })
        await Promise.resolve()
        await chart.comp.getChart().whenReady()
        chart.range = [data[0][0], data[5002][0]]
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const rows = chart.hub.mainOv.data
        let reads = 0
        const time = rows[2500][0]
        Object.defineProperty(rows[2500], 0, { get() { reads++; return time } })
        const count = event => {
            reads = 0
            chart.events.emitSpec('grid-0', event)
            return reads
        }
        const full = count('update-grid')
        const moves = []
        for (let i = 0; i < 5; i++) {
            Object.assign(chart.cursor, { visible: true, gridId: 0, x: 200 + i, y: 200 })
            moves.push(count('update-cursor-grid'))
        }
        chart.destroy()
        return { full, moves }
    }, splines)
    const cached = await run(16)
    // One read per move compares the row. Drawing reads it more often.
    assert.ok(cached.full > 1)
    assert.deepEqual(cached.moves.slice(1), [1, 1, 1, 1])
    const large = await run(40)
    assert.deepEqual(large.moves, Array(5).fill(large.full))
})

test('saved pixels follow resizes and density changes and are freed with the chart', async t => {
    const { page, move } = await openCachePage(t, [candlesAndLine, candlesAndLine])
    await page.evaluate(() => {
        window.saved = new Set()
        const drawImage = CanvasRenderingContext2D.prototype.drawImage
        CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
            if (!source.isConnected) window.saved.add(source)
            return drawImage.call(this, source, ...args)
        }
        window.savedPixels = () =>
            [...window.saved].reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)
    })
    const check = async () => {
        await move(200, 100)
        await move(240, 110)
        await move(280, 120)
        assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
        return page.evaluate(() => window.savedPixels())
    }
    const small = await check()
    assert.ok(small > 0)
    await page.evaluate(() => { window.chart.width = 760 })
    await page.evaluate(() => window.frames2())
    assert.ok((await check()) > small)
    await page.evaluate(() => Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true }))
    assert.ok((await check()) > small * 3)
    // 760 x 440 at 6x is above the limit for the whole chart, though each pane is below it.
    await page.evaluate(() => Object.defineProperty(window, 'devicePixelRatio', { value: 6, configurable: true }))
    await move(200, 100)
    await move(240, 110)
    assert.equal(await page.evaluate(() => window.savedPixels()), 0)
    await page.evaluate(() => Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true }))
    const two = await check()
    await page.evaluate(async () => {
        window.chart.data.panes.pop()
        window.chart.fullReset?.()
        window.chart.update()
        await window.frames2()
    })
    assert.ok((await page.evaluate(() => window.savedPixels())) < two)
    await page.evaluate(() => window.chart.destroy())
    assert.equal(await page.evaluate(() => window.savedPixels()), 0)
})

test('redraws the whole pane after the browser drops the canvas contents', async t => {
    const { page, move } = await openCachePage(t, [candlesAndLine])
    await move(200, 100)
    await move(240, 120)
    await page.evaluate(() => {
        const canvas = document.querySelector('.nvjs-grid canvas')
        canvas.dispatchEvent(new Event('contextlost', { cancelable: true }))
        canvas.getContext('2d').reset()
        canvas.dispatchEvent(new Event('contextrestored'))
    })
    await move(260, 130)
    assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
    // Losing only the saved bitmap must not blank the chart either.
    await page.evaluate(() => {
        const ctx = document.querySelector('.nvjs-grid canvas').getContext('2d')
        const drawImage = ctx.drawImage
        ctx.drawImage = (source, ...args) => {
            window.cacheCanvas = source
            drawImage.call(ctx, source, ...args)
        }
    })
    await move(280, 140)
    await page.evaluate(() => {
        window.cacheCanvas.getContext('2d').reset()
        window.cacheCanvas.dispatchEvent(new Event('contextlost'))
    })
    await move(300, 150)
    assert.equal(await page.evaluate(() => window.matchesFreshDraw()), true)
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

test('a custom override and edited built-in scripts stay on their own chart', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const open = async scripts => {
            const root = document.createElement('div')
            document.body.append(root)
            const chart = new NightVision(root, {
                width: 600,
                height: 300,
                scripts,
                config: { CANDLE_TIME: false },
                data: { panes: [{ overlays: [{ type: 'Candles', data: window.sampleRows() }] }] }
            })
            await Promise.resolve()
            await chart.comp.getChart().whenReady()
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
            return { chart, root }
        }
        const code = `// NavyJS~0.2-lite
[OVERLAY name=Candles, ctx=Canvas, version=1.0.0]
draw(ctx) { }
`
        const first = await open([])
        const second = await open([])
        const custom = await open([{ name: 'Candles', code }])
        const last = await open([])
        // The next chart must not see changes made to an open one
        const edited = await open([])
        const { prefabs, iScripts } = edited.chart.scriptHub
        prefabs.Candles.static.yRange = () => [1, 0]
        prefabs.Candles.make = () => null
        iScripts.SMA.code.update = ''
        const fresh = await open([])
        // A redraw can still be pending after readiness. Compare the settled charts
        await new Promise(done => setTimeout(done, 300))
        const pixels = [first, second, custom, last, fresh].map(({ root }) =>
            [...root.querySelectorAll('canvas')].map(canvas =>
                canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.join()
            ).join()
        )
        await fresh.chart.addIndicator(0, { type: 'SMA', props: { length: 5 } })
        const row = fresh.chart.hub.allOverlays().find(ov => ov.prod).data.at(-1)
        const sma = window.sampleRows().slice(-5).reduce((sum, x) => sum + x[4], 0) / 5
        for (const { chart } of [first, second, custom, last, edited, fresh]) chart.destroy()
        return { same: pixels.map(image => image === pixels[0]), sma: Math.abs(row[1] - sma) < 1e-8 }
    })
    assert.deepEqual(result, { same: [true, true, false, true, true], sma: true })
})

test('a destroyed chart and its edited scripts are garbage collected', {
    skip: browserName !== 'chromium'
}, async t => {
    const page = await openChartPage(t)
    // The first chart parses the scripts and the second one uses the shared result
    await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        window.refs = []
        for (let i = 0; i < 2; i++) {
            const root = document.body.appendChild(document.createElement('div'))
            const chart = new NightVision(root, {
                width: 600,
                height: 300,
                data: { panes: [{ overlays: [{ type: 'Candles', data: window.sampleRows() }] }] }
            })
            await Promise.resolve()
            await chart.comp.getChart().whenReady()
            const { prefabs, iScripts } = chart.scriptHub
            const buffer = new Uint8Array(1024 * 1024)
            prefabs.Candles.static.yRange = () => [buffer[0], chart.data.panes.length]
            const { static: statics, make } = prefabs.Candles
            window.refs.push([chart, buffer, statics, make, iScripts.SMA].map(x => new WeakRef(x)))
            chart.destroy()
            root.remove()
        }
    })
    const session = await page.context().newCDPSession(page)
    let alive
    for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(100)
        await session.send('HeapProfiler.collectGarbage')
        alive = await page.evaluate(() => window.refs.map(refs => refs.map(ref => !!ref.deref())))
        if (!alive.flat().includes(true)) break
    }
    const released = Array(5).fill(false)
    assert.deepEqual(alive, [released, released])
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

test('columns give the results of the original loops in the packaged worker', async t => {
    const page = await openChartPage(t)
    const run = async custom => {
        const created = page.waitForEvent('worker')
        await page.evaluate(async custom => {
            const { NightVision } = await import('night-vision-ts')
            const types = ['SMA', 'EMA', 'RSI', 'MACD', 'BB', 'ATR', 'Stoch', 'KC', 'Ichimoku']
            window.columns?.destroy()
            window.columns = new NightVision('chart', {
                width: 900,
                height: 500,
                scripts: [{ code: '// NavyJS ~ 0.2-lite\n[INDICATOR name=Idle, version=1.0.0]\n[UPDATE]\nlet x = 1' }],
                data: { panes: [{ overlays: [{ type: 'Candles', data: [] }], scripts: [
                    ...types.map(type => ({ type, uuid: type, props: {} })),
                    // Any custom indicator turns the columns off
                    ...(custom ? [{ type: 'Idle', uuid: 'idle', props: {} }] : [])
                ] }] }
            })
        }, custom)
        const worker = await created
        await worker.evaluate(() => {
            self.columns = 0
            self.Float64Array = new Proxy(Float64Array, {
                construct(target, args, newTarget) {
                    // 5000 candles & a few earlier ones
                    if (args[0] > 5000 && args[0] < 5100) self.columns++
                    return Reflect.construct(target, args, newTarget)
                }
            })
        })
        const output = await page.evaluate(async () => {
            const chart = window.columns
            const row = i => {
                const close = 100 + 5 * Math.sin(i / 90) + Math.sin(i * 3.2)
                return [1704067200000 + i * 60000, close - 0.3, close + 1, close - 1, close, 1]
            }
            const results = []
            // Exact text, also for NaN & -0
            const text = x => (Object.is(x, -0) ? '-0' : String(x))
            const save = () => results.push(chart.hub.allOverlays().filter(x => x.prod)
                .map(x => `${x.prod} ${x.name} ${x.type} ${x.data.map(row => row.map(text)).join(';')}`))
            await chart.setSeries(Array.from({ length: 6200 }, (_, i) => row(i)))
            save()
            for (let i = 6199; i < 6203; i++) {
                await chart.updateCandle([...row(i).slice(0, 4), row(i)[1], 2])
                await chart.updateCandle(row(i))
            }
            save()
            await chart.updateIndicator(0, 1, { props: { length: 30 } })
            save()
            return results
        })
        return { output, columns: await worker.evaluate(() => self.columns) }
    }
    const fast = await run(false)
    const original = await run(true)
    assert.ok(fast.columns > 0)
    assert.equal(original.columns, 0)
    assert.equal(fast.output[0].length, 11)
    assert.deepEqual(fast.output, original.output)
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

test('the worker keeps higher timeframe candles current through history and live updates', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows(3000)
        const daily = `// Navy ~ 0.2-lite
[INDICATOR name=Daily, version=1.0.0]
[UPDATE]
let a = sym('1D')
Splines([a.open[0], a.high[0], a.low[0], a.close[0], a.vol[0]])
`
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            scripts: [{ code: daily }],
            data: {
                panes: [
                    { overlays: [{ type: 'Candles', data: [] }], scripts: [{ type: 'Daily' }] }
                ]
            }
        })
        window.chart = chart
        await chart.setSeries(rows.map(row => row.slice()))
        const day = 86400000
        const expected = t => {
            const sub = rows.filter(row => row[0] <= t && row[0] >= t - (t % day))
            return [
                t,
                sub[0][1],
                Math.max(...sub.map(row => row[2])),
                Math.min(...sub.map(row => row[3])),
                sub.at(-1)[4],
                sub.reduce((sum, row) => sum + row[5], 0)
            ]
        }
        const checks = []
        const check = i => checks.push([window.indicator().data[i], expected(rows[i][0])])
        ;[1, 1439, 1440, 2000, 2999].forEach(check)
        const [last] = rows.at(-1)
        rows[2999] = [last, 3000, 3500, 2900, 3100, 7]
        await chart.updateCandle(rows[2999].slice())
        check(2999)
        rows.push([last + 60000, 3100, 3600, 3000, 3200, 8])
        await chart.updateCandle(rows[3000].slice())
        check(3000)
        chart.destroy()
        return checks
    })
    assert.equal(result.length, 7)
    for (const [actual, expected] of result) assert.deepEqual(actual, expected)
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

test('worker tracks extrema history once per window', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            scripts: [
                {
                    code: `// Navy ~ 0.2-lite
[INDICATOR name=Extrema, version=1.0.0]
[UPDATE]
let source = [1, 4, 4, -2]
let reads = 0
Object.defineProperty(source, '__id__', { get() { reads++; return 'source' } })
let top = highest(source, 200)[0]
source[2] = 8
let offsetHigh = highestbars(source, 200)[0]
let bottom = lowest(source, 200)[0]
let offsetLow = lowestbars(source, 200)[0]
Spline([top, offsetHigh, bottom, offsetLow, reads])
`
                }
            ],
            data: { panes: [{ overlays: [{ type: 'Candles', data: window.sampleRows() }] }] }
        })
        await chart.addIndicator(0, { type: 'Extrema' })
        const row = chart.hub
            .allOverlays()
            .find(overlay => overlay.prod)
            .data.at(-1)
        chart.destroy()
        return row.slice(1)
    })
    assert.deepEqual(result.slice(0, 4), [4, -2, -2, -3])
    assert.ok(result[4] <= 4)
})

test('autoPrec rechecks live prices without converting unchanged numbers on every bar', async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    await page.goto(origin)
    await page.waitForFunction(() => window.sampleRows)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const code = `// Navy ~ 0.2-lite
[INDICATOR name=Digits, version=1.0.0]
[UPDATE]
let calls = 0
const original = Number.prototype.toString
Number.prototype.toString = function() {
    calls++
    return original.call(this)
}
let digits
try {
    digits = autoPrec()
} finally {
    Number.prototype.toString = original
}
Spline([digits, calls], {})
`
        const data = window.sampleRows()
        const chart = new NightVision('chart', {
            scripts: [{ code }],
            data: { panes: [{
                overlays: [{ type: 'Candles', main: true, data }],
                scripts: [{ type: 'Digits' }]
            }] }
        })
        await chart.exportState()
        const last = () => chart.hub.allOverlays().find(o => o.prod).data.at(-1).slice(1)
        const history = last()
        const row = [...data.at(-1)]
        row[4] += 0.125
        await chart.updateCandle(row)
        return [history, last()]
    })
    assert.deepEqual(result, [[0, 0], [3, 1]])
})

// Builds the same chart in different places. `n` counts animation-frame callbacks.
async function openPlacementPage(t) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 600 }, deviceScaleFactor: 2 })
    const problems = []
    page.on('pageerror', error => problems.push(error.message))
    page.on('console', message => {
        if (['warning', 'error'].includes(message.type())) problems.push(message.text())
    })
    t.after(async () => {
        await page.close()
        assert.deepEqual(problems, [])
    })
    await page.goto(origin)
    await page.waitForFunction(() => window.sampleRows)
    await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const requestFrame = window.requestAnimationFrame.bind(window)
        let frames = 0
        window.requestAnimationFrame = callback => requestFrame(time => {
            frames++
            callback(time)
        })
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        const canvases = root => [...root.querySelectorAll('canvas')]
        window.placement = {
            wait,
            canvases,
            create(id, target, options = {}) {
                return new NightVision(target, {
                    id, width: 700, height: 360, config: { CANDLE_TIME: false }, ...options,
                    data: { panes: [
                        { overlays: [{ type: 'Candles', data: window.sampleRows() }] },
                        { overlays: [{ type: 'Spline', data: window.sampleRows().map(row => [row[0], row[4]]) }] }
                    ] }
                })
            },
            pixels: root => canvases(root).map(canvas => canvas.toDataURL()),
            // Slow machines need longer to finish drawing. A chart that never stops still returns a count.
            async idleFrames() {
                await wait(400)
                const end = performance.now() + 10000
                let count
                do {
                    const before = frames
                    await wait(300)
                    count = frames - before
                } while ((count || !frames) && performance.now() < end)
                return count
            }
        }
    })
    return page
}

test('detached charts stop requesting frames and match an attached chart once shown', async t => {
    const page = await openPlacementPage(t)
    const result = await page.evaluate(async () => {
        const { create, pixels, idleFrames, wait } = window.placement
        const host = document.getElementById('chart')
        const [attached, late, removed, unused] = Array.from({ length: 4 }, () => document.createElement('div'))
        host.append(attached, removed)
        create('attached', attached)
        create('late', late)
        const removedChart = create('removed', removed)
        const unusedChart = create('unused', unused)
        await wait(300)
        removed.remove()
        removedChart.colors = {} // Mounts new canvases outside the document
        const idle = await idleFrames()
        unusedChart.destroy()
        host.append(late, removed)
        await wait(100)
        return {
            idle,
            late: JSON.stringify(pixels(late)) === JSON.stringify(pixels(attached)),
            removed: JSON.stringify(pixels(removed)) === JSON.stringify(pixels(attached)),
            unused: unused.childElementCount
        }
    })
    assert.deepEqual(result, { idle: 0, late: true, removed: true, unused: 0 })
})

test('a detached chart draws nothing until its first frame in the document', async t => {
    const page = await openPlacementPage(t)
    const result = await page.evaluate(async () => {
        const { create, pixels, wait } = window.placement
        const host = document.getElementById('chart')
        document.body.style.fontSize = '26px'
        let draws = 0
        const { clearRect } = CanvasRenderingContext2D.prototype
        CanvasRenderingContext2D.prototype.clearRect = function (...args) {
            draws++
            return clearRect.apply(this, args)
        }
        const options = { config: { CANDLE_TIME: false, FONT: '0.5em monospace' } }
        const [late, hidden, unused, attached] = Array.from({ length: 4 }, () => document.createElement('div'))
        const stream = async chart => {
            await wait(100)
            const time = window.sampleRows().at(-1)[0]
            await chart.updateCandle([time, 170, 190, 160, 185, 900])
            await chart.updateCandle([time + 60000, 185, 195, 180, 182, 900])
            await wait(100)
        }

        const ratio = window.devicePixelRatio
        Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true })
        const charts = [create('late', late, options), create('hidden', hidden, options), create('unused', unused, options)]
        await Promise.all(charts.map(stream))
        const detachedDraws = draws
        Object.defineProperty(window, 'devicePixelRatio', { value: ratio, configurable: true })
        host.append(attached)
        await stream(create('attached', attached, options))

        draws = 0
        charts[2].destroy()
        await wait(50)
        const destroyedDraws = draws
        const painted = () => new Promise(resolve => requestAnimationFrame(() => {
            const channel = new MessageChannel()
            channel.port1.onmessage = resolve
            channel.port2.postMessage(null)
        }))
        const expected = JSON.stringify(pixels(attached))
        // Page styles can leave a canvas without a size
        const style = document.createElement('style')
        style.textContent = '#late canvas { width: 0; height: 0 } #hidden { display: none }'
        document.head.append(style)
        host.append(late, hidden)
        await painted()
        const first = JSON.stringify(pixels(late)) === expected
        style.remove()
        await painted()
        return { detachedDraws, destroyedDraws, first, shown: JSON.stringify(pixels(hidden)) === expected }
    })
    assert.deepEqual(result, { detachedDraws: 0, destroyedDraws: 0, first: true, shown: true })
})

test('charts in shadow roots draw, measure text and follow the pointer', async t => {
    const page = await openPlacementPage(t)
    const result = await page.evaluate(async () => {
        const { create, canvases, pixels, idleFrames } = window.placement
        const attached = document.createElement('div')
        document.getElementById('chart').append(attached)
        create('attached', attached)
        const targets = [0, 1].map(() => {
            const host = document.createElement('div')
            document.body.prepend(host)
            const target = document.createElement('div')
            host.attachShadow({ mode: 'open' }).append(target)
            return target
        })
        window.shadowCharts = targets.map((target, i) => create(`shadow-${i}`, target))
        // Same ids as in the other root
        for (const canvas of canvases(targets[1])) canvas.id = canvas.id.replace('shadow-1', 'shadow-0')
        const idle = await idleFrames()
        const expected = JSON.stringify(pixels(attached))

        // Some browsers block text metrics. The DOM fallback has to work here too.
        const context = canvases(targets[0])[0].getContext('2d')
        const { width } = context.measureText('100.00')
        context.measureTextOrg = () => ({ width: 0 })
        const fallback = context.measureText('100.00').width
        return { idle, same: targets.map(target => JSON.stringify(pixels(target)) === expected), width, fallback }
    })
    assert.deepEqual({ idle: result.idle, same: result.same }, { idle: 0, same: [true, true] })
    assert.ok(Math.abs(result.width - result.fallback) < 3, JSON.stringify(result))

    const box = await page.evaluate(() => {
        const { x, y } = window.shadowCharts[1].root.querySelector('.nvjs-grid canvas').getBoundingClientRect()
        return { x, y, range: window.shadowCharts[1].range[0] }
    })
    await page.mouse.move(box.x + 200, box.y + 80)
    await page.waitForFunction(() => window.shadowCharts[1].cursor.pointerX > 190)
    await page.mouse.down()
    await page.mouse.move(box.x + 260, box.y + 80, { steps: 4 })
    await page.mouse.up()
    await page.waitForFunction(range => window.shadowCharts[1].range[0] < range, box.range)
    assert.equal(await page.evaluate(() => Number.isFinite(window.shadowCharts[0].cursor.pointerX)), false)
})

test('a grid without height waits for its size and then draws and takes input', async t => {
    const page = await openPlacementPage(t)
    const result = await page.evaluate(async () => {
        const { create, pixels, idleFrames } = window.placement
        const [normal, empty] = [0, 1].map(() => document.createElement('div'))
        document.getElementById('chart').append(empty, normal)
        create('normal', normal)
        window.chart = create('empty', empty, { height: 28 }) // Only the time scale fits
        const idle = await idleFrames()
        const heights = window.chart.layout.grids.map(grid => grid.height)
        window.chart.height = 360
        await idleFrames()
        return { idle, heights, same: JSON.stringify(pixels(empty)) === JSON.stringify(pixels(normal)) }
    })
    assert.deepEqual(result, { idle: 0, heights: [0, 0], same: true })
    const box = await page.locator('#empty .nvjs-grid canvas').first().boundingBox()
    await page.mouse.move(box.x + 200, box.y + 80)
    await page.waitForFunction(() => window.chart.cursor.pointerX > 190)
})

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

test('empty script assignments verify history and respect queued library replacements', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        await chart.comp.getChart().whenReady()
        const calls = []
        const exec = chart.ww.exec.bind(chart.ww)
        chart.ww.exec = (type, data) => {
            calls.push(data?.history ? 'verify' : type)
            return exec(type, data)
        }
        let refresh
        const load = chart.hub.loadScripts.bind(chart.hub)
        chart.hub.loadScripts = (...args) => (refresh = load(...args))
        async function replace(...lists) {
            for (const list of lists) chart.scripts = list
            await chart._scriptsReady
            await refresh
            return calls.splice(0)
        }

        const custom = [{ code: `
            // Navy ~ 0.2-lite
            [INDICATOR name=SMA, version=1.0.0]
            [UPDATE]
            Spline(close[0] * 2)
        ` }]
        async function pixels() {
            await new Promise(requestAnimationFrame)
            chart.update('layout', { immediate: true, layout: false })
            if (!window.hasCandlePixels()) throw new Error('Missing candle pixels')
            return window.chartPixels()
        }
        await replace([])
        const before = await pixels()
        const repeated = await replace([])
        const samePixels = before === await pixels()
        chart.hub.mainOv.data.at(-3)[4] += 10
        const correction = await replace([])
        const corrected = window.indicator().data.at(-1)[1]
        const install = await replace([], custom)
        const doubled = window.indicator().data.at(-1)[1]
        const again = await replace(custom)
        const reset = await replace(custom, [])
        const restored = window.indicator().data.at(-1)[1]
        const expected = window.expectedSma()
        const close = chart.hub.mainOv.data.at(-1)[4]
        chart.scripts = []
        const ready = chart._scriptsReady
        chart.destroy()
        const stopped = await ready.catch(error => error.name)
        return { repeated, samePixels, correction, corrected, install, doubled, again, reset,
            restored, expected, close, stopped }
    })
    const full = ['upload-data', 'exec-all-scripts']
    assert.deepEqual(result.repeated, ['scripts-ready', 'verify'])
    assert.equal(result.samePixels, true)
    assert.deepEqual(result.correction, ['scripts-ready', 'verify', ...full])
    assert.equal(result.corrected, result.expected)
    assert.deepEqual(result.install, ['scripts-ready', 'upload-scripts', ...full])
    assert.equal(result.doubled, result.close * 2)
    assert.deepEqual(result.again, ['upload-scripts', ...full])
    assert.deepEqual(result.reset, ['upload-scripts', 'upload-scripts', ...full])
    assert.equal(result.restored, result.expected)
    assert.equal(result.stopped, 'AbortError')
})

test('a remounted chart uploads its own library and reuses it after live ticks', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart())
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const previous = window.chart
        previous.destroy()
        const calls = []
        const post = Worker.prototype.postMessage
        Worker.prototype.postMessage = function (msg, ...args) {
            calls.push(msg.data?.history ? 'verify' : msg.type)
            return post.call(this, msg, ...args)
        }
        try {
            window.createChart()
            const chart = window.chart
            await Promise.resolve()
            await chart.comp.getChart().whenReady()
            const mount = calls.splice(0)
            const last = chart.hub.mainOv.data.at(-1)
            await chart.updateCandle([last[0], 180, 190, 175, 185, 1000])
            await chart.updateCandle([last[0] + 60000, 185, 192, 180, 190, 1100])
            let refresh
            const load = chart.hub.loadScripts.bind(chart.hub)
            chart.hub.loadScripts = (...args) => (refresh = load(...args))
            chart.scripts = []
            await chart._scriptsReady
            await refresh
            return { mount, calls, actual: window.indicator().data.at(-1)[1], expected: window.expectedSma() }
        } finally {
            Worker.prototype.postMessage = post
            window.chart.destroy()
        }
    })
    assert.deepEqual(result.mount, ['upload-scripts', 'upload-data', 'exec-all-scripts'])
    assert.deepEqual(result.calls, ['update-data', 'update-data', 'scripts-ready', 'verify'])
    assert.equal(result.actual, result.expected)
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

test('transfers mixed candles and preserves their columns in a worker script', async t => {
    const page = await openChartPage(t)
    const result = await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const rows = window.sampleRows(1024)
        rows[1].pop()
        rows[2].push(-0)
        rows[3][5] = NaN
        const chart = new NightVision('chart', {
            width: 900,
            height: 500,
            scripts: [
                {
                    name: 'Echo',
                    code: `// Navy ~ 0.2-lite
[INDICATOR name=Echo]
[UPDATE]
const row = ohlcv[iter]
Spline([5 in row ? 1 : 0, ...row.slice(1)], { name: 'Echo' })`
                }
            ],
            data: {
                panes: [{ overlays: [{ type: 'Candles', data: rows }], scripts: [{ type: 'Echo' }] }]
            }
        })
        await Promise.resolve()
        await chart.comp.getChart().whenReady()
        const worker = chart.ww.worker
        const post = worker.postMessage.bind(worker)
        const transfers = []
        worker.postMessage = (message, transfer) => {
            if (message.type === 'upload-data') {
                transfers.push(transfer?.includes(message.data.dss.ohlcv.values.buffer) ?? false)
            }
            post(message, transfer)
        }
        async function matches() {
            await chart.se.uploadAndExec()
            const output = chart.hub.allOverlays().find(overlay => overlay.prod).data
            return output.length === rows.length && rows.every((row, i) => {
                const expected = [row[0], Number(5 in row), ...row.slice(1)]
                return expected.length === output[i].length &&
                    expected.every((value, j) => Object.is(value, output[i][j]))
            })
        }
        const packed = await matches()
        rows[4][5] = undefined
        delete rows[5][5]
        const cloned = await matches()
        chart.destroy()
        return { transfers, packed, cloned }
    })
    assert.deepEqual(result, { transfers: [true, false], packed: true, cloned: true })
})

for (const indexBased of [false, true]) {
    test(`draws the new series while scripts run, indexBased=${indexBased}`, async t => {
        const page = await browser.newPage()
        t.after(() => page.close())
        await page.goto(origin)
        await page.waitForFunction(() => window.createChart)
        await page.evaluate(indexBased => window.createChart(indexBased, { config: { CANDLES_FIRST: true } }), indexBased)
        await waitForChart(page)
        const result = await page.evaluate(async () => {
            const c = window.chart
            const rows = window.sampleRows(30000)
            const exec = c.ww.exec.bind(c.ww)
            const frame = () => new Promise(requestAnimationFrame)
            const failure = new Error('script failed')
            let release
            let started
            let fail = false
            let remakes = 0
            c.events.on('test:remake-grid', () => remakes++)
            c.ww.exec = async (type, ...args) => {
                if (type === 'exec-all-scripts') {
                    await new Promise(resolve => {
                        release = resolve
                        started()
                    })
                    if (fail) throw failure
                }
                return exec(type, ...args)
            }
            const hold = async operation => {
                remakes = 0
                const entered = new Promise(resolve => { started = resolve })
                let settled = false
                const pending = operation().finally(() => { settled = true })
                await entered
                await frame()
                await frame()
                const view = {
                    settled, remakes,
                    pixels: window.chartPixels(),
                    candles: window.hasCandlePixels(),
                    close: Number(document.querySelectorAll('.nvjs-ll-value')[3]?.textContent),
                    length: window.indicator().data.length,
                    offset: window.indicator().indexOffset
                }
                release()
                try {
                    await pending
                } catch (error) {
                    if (error !== failure) throw error
                    view.failed = true
                }
                return view
            }
            await frame()
            await frame()
            const before = window.chartPixels()
            const small = await hold(() => c.setSeries(window.sampleRows(10000, 1704153600000)))
            const swap = await hold(() => c.setSeries(rows))
            const count = window.indicator().data.length
            const older = window.sampleRows(10, rows[0][0] - 600000)
            const prepend = await hold(() => c.prependSeries(older))
            fail = true
            const replacement = window.sampleRows(30000, 1704153600000)
            const failed = await hold(() => c.setSeries(replacement.slice(0, -1)))
            await frame()
            await frame()
            const afterError = window.indicator().data.length
            const errorClose = Number(document.querySelectorAll('.nvjs-ll-value')[3]?.textContent)
            c.ww.exec = exec
            await c.updateCandle(replacement.at(-1))
            return {
                skipped: before === small.pixels, changed: small.pixels !== swap.pixels, swap: { ...swap, pixels: undefined }, count,
                prepend: { ...prepend, pixels: undefined }, failed: failed.failed, afterError,
                errorClose, last: rows.at(-1)[4], previous: replacement.at(-2)[4],
                recovered: window.indicator().data.at(-1)[1], expected: window.expectedSma()
            }
        })
        assert.equal(result.skipped, true)
        assert.equal(result.swap.remakes, 0)
        assert.equal(result.prepend.remakes, 0)
        assert.equal(result.changed, true)
        assert.equal(result.swap.candles, true)
        assert.equal(result.swap.settled, false)
        assert.equal(result.swap.close, result.last)
        assert.equal(result.swap.length, 0)
        assert.equal(result.count, 30000)
        assert.equal(result.prepend.settled, false)
        assert.equal(result.prepend.length, result.count)
        if (indexBased) assert.equal(result.prepend.offset, 10)
        assert.equal(result.failed, true)
        assert.equal(result.afterError, 0)
        assert.equal(result.errorClose, result.previous)
        assert.equal(result.recovered, result.expected)
    })
}

async function trackIndicatorLengths(page) {
    await page.evaluate(() => {
        for (const c of [window.chart, window.peer].filter(Boolean)) {
            const exec = c.ww.exec.bind(c.ww)
            c.lengths = []
            c.ww.exec = (type, ...args) => {
                if (type === 'exec-all-scripts') {
                    c.lengths.push(c.hub.allOverlays().find(ov => ov.prod).data.length)
                }
                return exec(type, ...args)
            }
        }
    })
}

for (const rolling of [true, false]) {
    const change = rolling ? 'rolling the window' : 'adding older candles'
    test(`CANDLES_FIRST retains indicators when ${change} with setSeries`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(() => window.createChart(false, { config: { CANDLES_FIRST: true } }))
        await waitForChart(page)
        await page.evaluate(() => window.chart.setSeries(window.sampleRows(20000)))
        await trackIndicatorLengths(page)
        const lengths = await page.evaluate(async rolling => {
            const rows = window.sampleRows(20001)
            const next = rolling
                ? rows.slice(1)
                : [...window.sampleRows(500, rows[0][0] - 500 * 60000), ...rows.slice(0, -1)]
            await window.chart.setSeries(next)
            // A different symbol can share every timestamp.
            await window.chart.setSeries(next.map(([time, ...values]) => [time, ...values.map(v => v + 10)]))
            return window.chart.lengths
        }, rolling)
        assert.deepEqual(lengths, [20000, 0])
        await checkSma(page)
    })
}

test('CANDLES_FIRST keeps indicators when replacement panes reuse their IDs', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart(false, { config: { CANDLES_FIRST: true } }))
    await waitForChart(page)
    await trackIndicatorLengths(page)
    const lengths = await page.evaluate(async () => {
        const c = window.chart
        const pane = c.data.panes[0]
        const overlays = pane.overlays.map(ov => ov.main ? { ...ov, data: window.sampleRows(20000, 1704153600000) } : ov)
        const load = c.hub.loadScripts.bind(c.hub)
        let pending
        c.hub.loadScripts = (...args) => pending = load(...args)
        c.data = { panes: [{ ...pane, overlays }] }
        await pending
        return c.lengths
    })
    assert.deepEqual(lengths, [80])
    await checkSma(page)
})

test('CANDLES_FIRST follows config assignments independently on two charts', async t => {
    const page = await openChartPage(t)
    await page.evaluate(async () => {
        window.createChart(false, { config: { CANDLES_FIRST: true } })
        const target = document.createElement('div')
        document.body.append(target)
        const { NightVision } = await import('night-vision-ts')
        window.peer = new NightVision(target, {
            id: 'peer', width: 680, height: 250,
            data: { panes: [{
                overlays: [{ type: 'Candles', data: window.sampleRows() }],
                scripts: [{ type: 'SMA', props: { length: 5 } }]
            }] }
        })
    })
    await waitForChart(page)
    await page.waitForFunction(() => window.peer.hub.allOverlays().some(ov => ov.prod && ov.data.length === 80))
    await trackIndicatorLengths(page)
    for (const enabled of [true, false]) {
        if (!enabled) {
            await page.evaluate(() => {
                window.chart.config = { CANDLES_FIRST: false }
                window.peer.config = { CANDLES_FIRST: true }
            })
            await waitForChart(page)
        }
        const lengths = await page.evaluate(async start => {
            const charts = [window.chart, window.peer]
            const updates = charts.map(c => c.setSeries(window.sampleRows(20000, start)))
            await Promise.all(updates)
            return charts.map(c => c.lengths.at(-1))
        }, enabled ? 1704153600000 : 1704240000000)
        assert.deepEqual(lengths, enabled ? [0, 80] : [20000, 0])
    }
    await page.evaluate(() => window.peer.destroy())
    await checkSma(page)
})

test('a tick sent while replacement candles upload waits for the new indicator rows', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => window.createChart(false, { config: { CANDLES_FIRST: true } }))
    await waitForChart(page)
    const result = await page.evaluate(async () => {
        const chart = window.chart
        const rows = window.sampleRows(20000, 1704153600000)
        const last = rows.at(-1)
        const state = chart.data
        state.panes[0].overlays.find(ov => ov.main).data = rows
        chart.data = state
        await chart.updateCandle([last[0], 100, 200, 50, 150, 9])
        await chart.addOverlay(0, { type: 'Spline', data: [] })
        const data = window.indicator().data
        const value = [data.length, Object.keys(data).length, data.at(-1)[1], window.expectedSma()]
        chart.destroy()
        return value
    })
    assert.deepEqual(result.slice(0, 2), [20000, 20000])
    assert.equal(result[2], result[3])
})

for (const enabled of [false, true]) {
    test(`array-swapping ticks and polling keep indicator history, CANDLES_FIRST=${enabled}`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(enabled => window.createChart(false, {
            config: enabled ? { CANDLES_FIRST: true } : {}
        }), enabled)
        await waitForChart(page)
        const result = await page.evaluate(async () => {
            const c = window.chart
            await c.setSeries(window.sampleRows(20000))
            const main = c.hub.mainOv
            const tick = () => {
                const last = main.data.at(-1)
                main.data = [...main.data, [last[0] + 60000, 100, 110, 90, 105, 5]]
                return c.se.updateData()
            }
            await Promise.all(Array.from({ length: 5 }, tick))
            for (let i = 0; i < 5; i++) await tick()
            const lengths = [main.data.length, window.indicator().data.length]
            const exec = c.ww.exec.bind(c.ww)
            const history = []
            c.ww.exec = (type, ...args) => {
                // Verified resends patch the existing run with an update-data command.
                if (type === 'exec-all-scripts' || args[0]?.history) {
                    history.push(window.indicator()?.data.length)
                }
                return exec(type, ...args)
            }
            const rows = main.data.slice()
            rows[rows.length - 1] = [rows.at(-1)[0], 100, 110, 90, 108, 5]
            await c.setSeries(rows)
            await c.updateOverlay(0, 0, { data: rows })
            const loads = []
            const load = c.hub.loadScripts.bind(c.hub)
            c.hub.loadScripts = (...args) => {
                const pending = load(...args)
                loads.push(pending)
                return pending
            }
            for (let i = 0; i < 5; i++) {
                main.data = rows.slice()
                const state = c.data
                c.data = state
            }
            await Promise.all(loads)
            const next = window.sampleRows(20010, 1704153600000)
            await c.setSeries(next)
            c.ww.exec = exec
            // Let the preceding grid's metadata refresh paint before taking the snapshot.
            await new Promise(resolve => setTimeout(resolve, 0))
            await new Promise(requestAnimationFrame)
            await new Promise(requestAnimationFrame)
            const before = window.chartPixels()
            let release, enter
            const entered = new Promise(resolve => { enter = resolve })
            c.ww.exec = async (type, ...args) => {
                if (type === 'exec-all-scripts') {
                    await new Promise(resolve => { release = resolve; enter() })
                }
                return exec(type, ...args)
            }
            c.data = { panes: [{
                overlays: [{ type: 'Candles', data: next }],
                scripts: [{ type: 'SMA', props: { length: 5 } }]
            }] }
            await entered
            await new Promise(requestAnimationFrame)
            const unchanged = window.chartPixels() === before
            release()
            await loads.at(-1)
            return { lengths, history, unchanged }
        })
        assert.deepEqual(result.lengths, [20010, 20010])
        assert.deepEqual(result.history, [...Array(7).fill(20010), enabled ? 0 : 20010])
        assert.equal(result.unchanged, true)
        await checkSma(page)
    })

    test(`custom ranges and failing indicators keep the normal worker path, CANDLES_FIRST=${enabled}`, async t => {
        const page = await openChartPage(t)
        await page.evaluate(enabled => window.createChart(false, {
            config: { CANDLES_FIRST: enabled },
            scripts: [{ code: `[OVERLAY name=Unsafe, ctx=Canvas, version=1.0.0]
draw(ctx) { }
yRange(data) => [data[data.length-1][1], data[0][1]]
[INDICATOR name=Checked, version=1.0.0]
[UPDATE]
if (close[0] > 50000) throw new Error('bad close')
Unsafe(sma(close, 5), {name:'Checked'})
` }],
            indicators: [{ type: 'SMA', props: { length: 5 } }, { type: 'Checked' }]
        }), enabled)
        await waitForChart(page)
        const result = await page.evaluate(async () => {
            const c = window.chart
            const rows = window.sampleRows(20000, 1704153600000)
            await c.setSeries(rows)
            const exec = c.ww.exec.bind(c.ww)
            let uploads = 0
            c.ww.exec = (type, ...args) => {
                if (type === 'upload-data') uploads++
                return exec(type, ...args)
            }
            const bad = rows.map(([time]) => [time, 60000, 60005, 59995, 60001, 1])
            const message = await c.setSeries(bad).catch(error => error.message)
            for (let i = 0; i < 3; i++) await c.updateCandle(bad.at(-1)).catch(() => {})
            return { uploads, message, lengths: c.hub.allOverlays().filter(o => o.prod).map(o => o.data.length) }
        })
        assert.deepEqual(result, { uploads: 1, message: 'bad close', lengths: [20000, 20000] })
    })
}

// Shared by the custom registration tests below. Every generated row of a
// chart is compared with a new chart that calculated the same input once.
async function openCustomPage(t) {
    const page = await openChartPage(t)
    await page.evaluate(async () => {
        const { NightVision } = await import('night-vision-ts')
        const header = '// Navy ~ 0.2-lite\n'
        window.customScripts = {
            overlay: { code: `${header}[OVERLAY name=PriceMarker, ctx=Canvas, version=1.0.0]
                draw(ctx) {
                    window.onMarkerDraw?.($core.hub)
                    ctx.fillStyle = '#00ffff40'
                    ctx.fillRect(100, 0, 30, $core.layout.height)
                }` },
            unused: { code: `${header}[INDICATOR name=Unused, version=1.0.0]\n[UPDATE]\nSpline(close[0] * 3)` },
            ema: { code: `${header}[INDICATOR name=EMA, version=1.0.0]\n[UPDATE]\nSpline(close[0] * 2)` }
        }
        window.customData = (rows, types = ['SMA', 'BB'], marker = false) => ({ panes: [{
            uuid: 'pane',
            overlays: [
                { uuid: 'candles', type: 'Candles', main: true, data: rows },
                ...(marker ? [{ uuid: 'marker', type: 'PriceMarker', data: [] }] : [])
            ],
            scripts: types.map((type, i) => ({ uuid: `s${i}`, type, props: { length: 5 + i } }))
        }] })
        window.openCustom = async (scripts, data, id = 'custom') => {
            const target = document.createElement('div')
            document.getElementById('chart').append(target)
            const chart = new NightVision(target, { id, width: 900, height: 500, scripts, data })
            // Remounts and script uploads chain several worker commands.
            const settle = async () => {
                for (let idle = 0; idle < 3; idle++) {
                    await new Promise(resolve => setTimeout(resolve, 10))
                    if (Object.keys(chart.ww.tasks).length) idle = -1
                }
                await chart.exportState()
            }
            await settle()
            const calls = []
            const exec = chart.ww.exec.bind(chart.ww)
            chart.ww.exec = (type, input) => {
                calls.push(type)
                return exec(type, input)
            }
            // Forget earlier calls, then name the ones this operation needed.
            const run = async operation => {
                calls.length = 0
                await operation()
                await settle()
                return calls.join()
            }
            return { chart, run }
        }
        window.outputs = chart => chart.hub.allOverlays().filter(ov => ov.prod)
        window.outputValues = chart =>
            JSON.stringify(window.outputs(chart).map(ov => [ov.prod, ov.type, ov.props, ov.settings, ov.data]))
        window.matchesFresh = async (chart, scripts, marker) => {
            const { panes } = chart.hub.data
            const data = window.customData(chart.hub.mainOv.data.map(row => row.slice()), [], marker)
            data.panes[0].scripts = panes[0].scripts.map(({ uuid, type, props }) => ({ uuid, type, props: { ...props } }))
            const fresh = await window.openCustom(scripts, data, 'fresh')
            const same = window.outputValues(chart) === window.outputValues(fresh.chart)
            fresh.chart.destroy()
            return same
        }
    })
    return page
}

const fullRun = 'upload-data,exec-all-scripts'

for (const writer of ['draw code', 'page']) {
    test(`reuse with a custom overlay replaces every row written by the ${writer}`, async t => {
        const page = await openCustomPage(t)
        const results = await page.evaluate(async writer => {
            const scripts = [window.customScripts.overlay]
            const rows = window.sampleRows(1500)
            const { chart, run } = await window.openCustom(scripts, window.customData(rows, undefined, true))
            const revise = () => {
                const row = rows.at(-1).slice()
                row[4] += 2
                return [...rows.slice(0, -1), row]
            }
            let added
            const operations = {
                data: () => { chart.data = window.customData(revise(), undefined, true) },
                series: () => chart.setSeries(revise()),
                colors: () => { chart.colors = { grid: '#aaaabb' } },
                edit: () => chart.updateIndicator(0, 's0', { props: { length: 9 } }),
                add: async () => { added = await chart.addIndicator(0, { type: 'EMA', props: { length: 7 } }) },
                remove: () => chart.removeIndicator(0, added)
            }
            const results = []
            for (const [name, operation] of Object.entries(operations)) {
                // Row 100 is outside the view and long before the live tail.
                let written = 0
                const write = hub => {
                    for (const ov of hub.allOverlays()) {
                        if (ov.prod && ov.data[100]) { ov.data[100][1] = -55; written++ }
                    }
                }
                if (writer === 'page') write(chart.hub)
                else {
                    window.onMarkerDraw = write
                    chart.update()
                    await new Promise(resolve => setTimeout(resolve, 100))
                    window.onMarkerDraw = undefined
                }
                const before = window.outputs(chart)
                const ids = new Set(before.map(ov => ov.uuid))
                const old = new Set(before.flatMap(ov => ov.data))
                const calls = await run(operation)
                const after = window.outputs(chart)
                results.push({
                    name, calls, written: written > 0,
                    reused: after.some(ov => ids.has(ov.uuid) || ov.data.some(row => old.has(row))),
                    same: await window.matchesFresh(chart, scripts, true)
                })
            }
            chart.destroy()
            return results
        }, writer)
        const expected = { data: 'update-data', series: 'update-data', colors: 'update-data' }
        for (const { name, ...result } of results) {
            assert.deepEqual(result, {
                calls: expected[name] || 'edit-scripts', written: true, reused: false, same: true
            }, name)
        }
        assert.equal(results.length, 6)
    })
}

test('a replaced built-in is never mistaken for the shipped one, before or after it runs', async t => {
    const page = await openCustomPage(t)
    const result = await page.evaluate(async () => {
        const scripts = [window.customScripts.ema]
        const { chart, run } = await window.openCustom(scripts, window.customData(window.sampleRows(200)))
        const same = []
        const step = async operation => {
            const calls = await run(operation)
            same.push(await window.matchesFresh(chart, scripts))
            return calls
        }
        const edit = length => () => chart.updateIndicator(0, 's0', { props: { length } })
        const recolor = grid => () => { chart.colors = { grid } }
        let ema
        const calls = [
            await step(edit(8)),
            await step(async () => { ema = await chart.addIndicator(0, { type: 'EMA' }) })
        ]
        const doubled = window.outputs(chart).find(ov => ov.prod === ema).data
            .every((row, i) => row[1] === chart.hub.mainOv.data[i][4] * 2)
        calls.push(await step(() => chart.removeIndicator(0, ema)))
        calls.push(await step(edit(9)), await step(recolor('#aaaabb')))
        calls.push(await step(() => chart.setSeries(window.sampleRows(200))))
        scripts.length = 0
        await run(() => { chart.scripts = [] })
        calls.push(await step(edit(10)), await step(recolor('#aaaacc')))
        chart.destroy()

        // Another chart has its own worker and its own definitions.
        const other = await window.openCustom([], window.customData(window.sampleRows(200)), 'other')
        const separate = await other.run(() => other.chart.addIndicator(0, { type: 'EMA' }))
        other.chart.destroy()
        return { calls, doubled, same, separate }
    })
    // The worker that received the custom indicator is never trusted again.
    assert.deepEqual(result.calls, Array(8).fill(fullRun))
    assert.equal(result.doubled, true)
    assert.ok(result.same.every(Boolean), JSON.stringify(result.same))
    assert.equal(result.separate, 'edit-scripts')
})

test('custom indicators, used or not, and unsafe overlay names keep full runs', async t => {
    const page = await openCustomPage(t)
    const calls = await page.evaluate(async () => {
        const result = []
        const rename = name => ({ code: window.customScripts.overlay.code.replace('PriceMarker', name) })
        for (const [script, types] of [
            [window.customScripts.unused, ['SMA']],
            [window.customScripts.unused, ['SMA', 'Unused']],
            [window.customScripts.ema, ['SMA', 'EMA']],
            [rename('Spline'), ['SMA']],
            [rename('Math'), ['SMA']],
            [rename('constructor'), ['SMA']]
        ]) {
            const { chart, run } = await window.openCustom([script], window.customData(window.sampleRows(200), types))
            const edit = length => () => chart.updateIndicator(0, 's0', { props: { length } })
            result.push(await run(edit(9)), await run(() => { chart.colors = { grid: '#aaaabb' } }))
            chart.destroy()
        }
        return result
    })
    assert.deepEqual(calls, Array(12).fill(fullRun))
})

test('replacing the script list or the worker starts from a full run', async t => {
    const page = await openCustomPage(t)
    const result = await page.evaluate(async () => {
        const { overlay } = window.customScripts
        const { chart, run } = await window.openCustom([overlay], window.customData(window.sampleRows(200), undefined, true))
        const edit = length => () => chart.updateIndicator(0, 's0', { props: { length } })
        const calls = [await run(edit(8))]
        const same = []
        for (const [i, scripts] of [[], [overlay], []].entries()) {
            window.outputs(chart)[1].data[50][1] = -55
            calls.push(await run(() => { chart.scripts = scripts }), await run(edit(9 + i)))
            same.push(await window.matchesFresh(chart, scripts.length ? scripts : [overlay], true))
        }

        // Script changes and edits queued together must settle in order.
        const pending = chart.updateIndicator(0, 's0', { props: { length: 20 } })
        chart.scripts = []
        chart.scripts = [overlay]
        await Promise.all([pending, chart.updateIndicator(0, 's1', { props: { length: 21 } })])
        same.push(await window.matchesFresh(chart, [overlay], true))

        // A restarted worker has no script library until the next upload.
        chart.ww.start()
        const restarted = [await run(() => { chart.scripts = [overlay] }), await run(edit(31))]
        same.push(await window.matchesFresh(chart, [overlay], true))

        // Destroy the chart after the request is sent and before any reply.
        const exec = chart.ww.exec
        chart.ww.exec = (type, input) => {
            queueMicrotask(() => chart.destroy())
            return exec(type, input)
        }
        const abandoned = edit(32)().catch(error => error.name)
        return { calls, same, restarted, abandoned: await abandoned }
    })
    const reload = `upload-scripts,${fullRun}`
    assert.deepEqual(result.calls, ['edit-scripts', ...Array(3).fill([reload, 'edit-scripts']).flat()])
    assert.ok(result.same.every(Boolean), JSON.stringify(result.same))
    assert.deepEqual(result.restarted, [reload, 'edit-scripts'])
    assert.equal(result.abandoned, 'AbortError')
})

test('repeated edits with a registered custom overlay keep the shipped lookback checks', async t => {
    const page = await openCustomPage(t)
    const result = await page.evaluate(async () => {
        const scripts = [window.customScripts.overlay]
        const data = window.customData(window.sampleRows(360), ['MOM', 'ATR', 'SMA'], true)
        const { chart, run } = await window.openCustom(scripts, data)
        const calls = []
        const wrong = []
        for (const length of [50, 12, '9', '100', 10, 12, 12.5, 11, 14]) {
            calls.push(await run(() => chart.updateIndicator(0, 's0', { props: { length } }).catch(() => {})))
            if (length !== 12.5 && !await window.matchesFresh(chart, scripts, true)) wrong.push(length)
        }
        chart.destroy()
        return { calls, wrong }
    })
    const edit = 'edit-scripts'
    assert.deepEqual(result, {
        calls: [edit, edit, fullRun, fullRun, fullRun, edit, fullRun, fullRun, edit], wrong: []
    })
})

test('a data assignment overlapping an edit never leaves fields from the replaced indicator', async t => {
    const page = await openCustomPage(t)
    const results = await page.evaluate(async () => {
        // This EMA sets no colour or precision, so stale ones would show.
        const { overlay, ema } = window.customScripts
        const target = { type: 'EMA' }
        const overlaps = {
            edit: chart => chart.updateIndicator(0, 's0', target),
            batch: chart => chart.batch(b => b.updateIndicator(0, 's0', target)),
            'in place': async chart => { chart.hub.panes()[0].scripts[0].type = 'EMA' }
        }
        const results = []
        for (const scripts of [[overlay, ema], [overlay]]) {
            for (const [name, overlap] of Object.entries(overlaps)) {
                const rows = window.sampleRows(200)
                const { chart, run } = await window.openCustom(scripts, window.customData(rows, undefined, true))
                await run(() => {
                    chart.data = window.customData(rows, undefined, true)
                    return overlap(chart)
                })
                // A verified refresh keeps the definitions it was sent for, so an
                // in-place change to a shipped type applies on the next call.
                if (name === 'in place' && scripts.length === 1) await run(() => chart.updateIndicator(0, 's1', {}))
                const custom = window.outputs(chart)[0].data.at(-1)[1] === rows.at(-1)[4] * 2
                results.push({ name, custom, same: await window.matchesFresh(chart, scripts, true) })
                chart.destroy()
            }
        }
        return results
    })
    assert.deepEqual(results, [true, false].flatMap(custom =>
        ['edit', 'batch', 'in place'].map(name => ({ name, custom, same: true }))))
})

for (const density of [1, 1.25, 2]) {
    test(`restores chart canvases and cursor caches at ${density}× density`, async t => {
        const page = await openChartPage(t, density)
        await page.evaluate(async () => {
            const { NightVision } = await import('night-vision-ts')
            const data = window.sampleRows()
            const pane = () => ({
                settings: { scaleTemplate: [['B'], ['A']] },
                overlays: [
                    { type: 'Candles', data },
                    { type: 'Spline', settings: { scale: 'B' }, data: data.map(r => [r[0], r[4]]) }
                ]
            })
            window.chart = new NightVision('chart', {
                width: 720, height: 440, config: { CANDLE_TIME: false },
                data: { panes: [pane(), pane()] }
            })
            await window.chart.setSeries(data)
        })
        await page.waitForFunction(() => document.querySelectorAll('canvas').length === 7)
        await page.mouse.move(300, 120)
        const failures = await page.evaluate(async () => {
            const chart = window.chart
            const canvases = [...document.querySelectorAll('canvas')]
            const grid = document.querySelector('.nvjs-grid canvas')
            const failures = []
            const draw = (cursorOnly = false) =>
                chart.update('layout', { immediate: true, layout: false, cursorOnly })
            const snapshot = () => canvases.map(c => c.toDataURL())
            function check(label, expected) {
                canvases.forEach((c, i) => {
                    if (c.getContext('2d').getTransform().a !== devicePixelRatio ||
                        c.toDataURL() !== expected[i]) failures.push([label, c.id])
                })
            }
            function lose(c) {
                if (!c.dispatchEvent(new Event('contextlost', { cancelable: true }))) {
                    throw new Error('Canvas restoration was canceled')
                }
            }
            function restore(c) {
                c.getContext('2d').reset()
                c.dispatchEvent(new Event('contextrestored'))
            }
            let cache
            const proto = CanvasRenderingContext2D.prototype
            const copy = proto.drawImage
            proto.drawImage = function (source, ...args) {
                if (source === grid && !this.canvas.isConnected) cache = this.canvas
                return copy.call(this, source, ...args)
            }
            draw()
            const before = snapshot()
            for (const order of ['visible', 'cache', 'cache-first', 'visible-first']) {
                draw(true)
                if (!cache) throw new Error('Cursor cache was not captured')
                const bitmap = cache
                if (order !== 'cache') lose(grid)
                if (order !== 'visible') lose(bitmap)
                if (order.startsWith('cache')) restore(bitmap)
                if (order !== 'cache') restore(grid)
                if (order === 'visible-first') restore(bitmap)
                check(order, before)
                draw(true)
                check(order + ' cursor', before)
                draw()
            }
            for (const c of canvases) {
                lose(c)
                restore(c)
            }
            check('all', before)

            canvases.forEach(lose)
            const last = chart.hub.mainOv.data.at(-1)
            await chart.updateCandle([last[0], 175, 190, 170, 185, 4000])
            Object.defineProperty(window, 'devicePixelRatio', { value: devicePixelRatio === 2 ? 1 : 2 })
            chart.resize(780, 500)
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            draw()
            const changed = snapshot()
            canvases.forEach(restore)
            check('tick and resize', changed)
            canvases.forEach(lose)
            chart.destroy()
            canvases.forEach(restore)
            return failures
        })
        assert.deepEqual(failures, [])
    })
}

test('removes canvas context listeners on destroy and remount', async t => {
    const page = await openChartPage(t)
    await page.evaluate(() => {
        const proto = HTMLCanvasElement.prototype
        const listeners = new Map()
        for (const method of ['addEventListener', 'removeEventListener']) {
            const original = proto[method]
            proto[method] = function (type, listener, ...args) {
                if (type === 'contextlost' || type === 'contextrestored') {
                    if (!listeners.has(this)) listeners.set(this, new Set())
                    listeners.get(this)[method === 'addEventListener' ? 'add' : 'delete'](listener)
                }
                return original.call(this, type, listener, ...args)
            }
        }
        window.activeCanvases = () => [...listeners].filter(([, handlers]) => handlers.size)
    })
    for (let mount = 0; mount < 2; mount++) {
        await page.evaluate(() => window.createChart())
        await waitForChart(page)
        await page.mouse.move(300 + mount * 20, 120)
        const counts = await page.evaluate(() => {
            window.chart.update('layout', { immediate: true, layout: false, cursorOnly: true })
            const active = window.activeCanvases()
            const visible = active.filter(([c]) => c.isConnected)
            const hidden = active.filter(([c]) => !c.isConnected)
            const counts = active.map(([, handlers]) => handlers.size)
            for (const [c] of visible) c.dispatchEvent(new Event('contextlost'))
            window.chart.destroy()
            for (const [c] of visible) c.dispatchEvent(new Event('contextrestored'))
            return [visible.length, hidden.length, Math.max(...counts), window.activeCanvases().length]
        })
        assert.deepEqual(counts, [3, 2, 1, 0])
    }
})

test('settings window values survive theme changes and full recalculations', { timeout: 90000 }, async t => {
    // Creates a chart with one indicator and drives its settings window with the mouse.
    async function open(t, script) {
        const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
        page.setDefaultTimeout(5000)
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        t.after(async () => {
            await page.close()
            assert.deepEqual(errors, [])
        })
        await page.goto(origin)
        await page.waitForFunction(() => window.sampleRows)
        await page.evaluate(async script => {
            const { NightVision } = await import('night-vision-ts')
            const data = window.sampleRows(120).map(row => [...row])
            window.chart = new NightVision('chart', {
                id: 'settings-window', width: 860, height: 480,
                data: { panes: [{ overlays: [{ type: 'Candles', main: true, data }], scripts: [script] }] }
            })
            window.script = () => window.chart.data.panes[0].scripts[0]
            // Resolves once the worker has answered everything sent before it.
            window.settled = async () => {
                await new Promise(resolve => setTimeout(resolve, 20))
                await window.chart._queueData(async () => {})
                await window.chart.se.updateScriptProps({ none: {} })
                await new Promise(resolve => setTimeout(resolve, 20))
            }
            window.sma = length => {
                const rows = window.chart.hub.mainOv.data.slice(-length)
                return rows.reduce((sum, row) => sum + row[4], 0) / length
            }
            window.drawn = () => {
                const ov = window.indicator()
                return { value: ov.data.at(-1)[1], color: ov.props.color, precision: ov.settings.precision }
            }
        }, script)
        await page.waitForFunction(() => window.indicator()?.data.length === 120)
        const panel = page.locator('.nvjs-indicator-settings-panel')
        const field = name => panel.locator('.nvjs-indicator-settings-prop-row')
            .filter({ has: page.locator(`span:text-is("${name}")`) }).locator('input').last()
        return {
            page, field,
            settle: () => page.evaluate(() => window.settled()),
            theme: async back => {
                await page.evaluate(back => { window.chart.colors = { back } }, back)
                await page.evaluate(() => window.settled())
            },
            show: async () => {
                const line = page.locator('.nvjs-legend-line').nth(1)
                await page.mouse.move(600, 400)
                await line.hover({ position: { x: 8, y: 8 } })
                await line.locator('.nvjs-gear').click()
                await panel.waitFor()
            },
            press: async name => {
                await panel.locator('button', { hasText: name }).click()
                await panel.waitFor({ state: 'detached' })
                await page.evaluate(() => window.settled())
            },
            checkSma: async (length, color, step) => {
                const result = await page.evaluate(length => ({
                    ...window.drawn(), expected: window.sma(length)
                }), length)
                assert.ok(Math.abs(result.value - result.expected) < 1e-8, `${step}: ${JSON.stringify(result)}`)
                assert.equal(result.color, color, step)
            }
        }
    }

    await t.test('keeps an applied color and length until the app changes them', async t => {
        const { page, field, theme, show, press, settle, checkSma } =
            await open(t, { type: 'SMA', props: { length: 5, color: '#ff0000' } })
        const precision = (await page.evaluate(() => window.drawn())).precision
        await show()
        await field('length').fill('20')
        await field('color').fill('#00ff00')
        await press('Apply')
        await checkSma(20, '#00ff00', 'apply')
        assert.equal((await page.evaluate(() => window.drawn())).precision, precision)
        await theme('#101020')
        await checkSma(20, '#00ff00', 'theme')

        const steps = {
            'update full': () => { window.chart.update('full') },
            'same script object': () => {
                const pane = window.chart.data.panes[0]
                window.chart.data = { panes: [{
                    overlays: pane.overlays.filter(ov => !ov.prod), scripts: pane.scripts
                }] }
            },
            setSeries: () => window.chart.setSeries(window.sampleRows(150)),
            prependSeries: () => window.chart.prependSeries(window.sampleRows(30, 1704067200000 - 30 * 60000)),
            addPane: () => window.chart.addPane(),
            batch: () => window.chart.batch(batch => { batch.addPane() }),
            state: async () => {
                const state = JSON.parse(JSON.stringify(await window.chart.exportState({ includeData: true })))
                window.chart.data = { panes: [] }
                await window.chart.importState(state)
            }
        }
        for (const [name, step] of Object.entries(steps)) {
            await page.evaluate(step)
            await settle()
            await checkSma(20, '#00ff00', name)
        }
        assert.deepEqual(await page.evaluate(() => window.script().props), { length: 20, color: '#00ff00' })

        // Cancel drops the edit, also after a theme change.
        await show()
        assert.equal(await field('length').inputValue(), '20')
        await field('length').fill('9')
        await press('Cancel')
        await theme('#201010')
        await checkSma(20, '#00ff00', 'cancel')

        // Values set by the app later win, and the window shows them.
        await page.evaluate(() => window.chart.updateIndicator(0, 0, { props: { length: 7 } }))
        await theme('#102010')
        await checkSma(7, '#00ff00', 'updateIndicator')
        await show()
        assert.equal(await field('length').inputValue(), '7')
        assert.equal(await field('color').inputValue(), '#00ff00')
        await press('Cancel')
        await page.evaluate(() => {
            const pane = window.chart.data.panes[0]
            window.chart.data = { panes: [{ overlays: pane.overlays,
                scripts: [{ type: 'SMA', props: { color: '#0000ff' } }] }] }
        })
        await settle()
        await checkSma(12, '#0000ff', 'new data')
        await show()
        assert.equal(await field('length').inputValue(), '12')
        assert.equal(await field('color').inputValue(), '#0000ff')
        await press('Cancel')
    })

    await t.test('changes only edited values when the app replaces the script meanwhile', async t => {
        const shared = { type: 'SMA', props: { length: 5, color: '#ff0000' } }
        const { page, field, theme, show, checkSma } = await open(t, shared)
        await page.evaluate(() => { window.original = window.script().props })
        await show()
        await field('color').fill('#00ff00')
        // Recalculation closes the window, so press Apply before it finishes.
        await page.evaluate(async () => {
            const { overlays, scripts } = window.chart.data.panes[0]
            window.chart.data = { panes: [{ overlays, scripts: [{ ...scripts[0], props: { length: 9, color: '#ff0000' } }] }] }
            document.querySelector('.nvjs-indicator-settings-btn-primary').click()
            await window.settled()
        })
        await checkSma(9, '#00ff00', 'apply')
        await theme('#101020')
        await checkSma(9, '#00ff00', 'theme')
        // Props objects can be shared between charts by the app.
        assert.deepEqual(await page.evaluate(() => window.original), shared.props)
    })

    await t.test('stores numbers and booleans with their own type', async t => {
        const { page, field, theme, show, press } = await open(t, { type: 'Stoch' })
        await show()
        await field('paramK').fill('30')
        await field('smooth').fill('')
        await press('Apply')
        const applied = await page.evaluate(() => window.drawn().value)
        await theme('#101020')
        assert.deepEqual(await page.evaluate(() => window.script().props), { paramK: 30 })
        assert.equal(await page.evaluate(() => window.drawn().value), applied)
        await show()
        assert.equal(await field('paramK').inputValue(), '30')
        assert.equal(await field('smooth').inputValue(), '3')
        await press('Cancel')
        await page.evaluate(() => window.chart.data = { panes: [{
            overlays: window.chart.data.panes[0].overlays.filter(ov => !ov.prod), scripts: [{ type: 'KC' }]
        }] })
        await page.evaluate(() => window.settled())
        await show()
        await field('trueRange').fill('false')
        await field('length').fill('')
        await press('Apply')
        assert.deepEqual(await page.evaluate(() => window.script().props), { trueRange: false })
        // An unfinished number must not make the layout impossible to save.
        await page.evaluate(() => window.chart.exportState())
    })

    await t.test('keeps list props as lists', async t => {
        const colors = ['#ff0000', '#00ff00']
        const { page, field, theme, show, press } = await open(t, { type: 'Ribbon', props: { colors, number: 2 } })
        const stored = () => page.evaluate(() => [window.script().props.colors, window.indicator().props.colors])
        await show()
        assert.equal(await field('colors').inputValue(), '#ff0000,#00ff00')
        await field('number').fill('3')
        await press('Apply')
        assert.deepEqual(await stored(), [colors, colors])
        await show()
        await field('colors').fill('rgba(0, 0, 255, 1), #00ff00')
        await press('Apply')
        const changed = ['rgba(0, 0, 255, 1)', '#00ff00']
        assert.deepEqual(await stored(), [changed, changed])
        await theme('#101020')
        assert.deepEqual(await stored(), [changed, changed])
        await page.evaluate(async () => window.chart.importState(await window.chart.exportState()))
        await page.evaluate(() => window.settled())
        assert.deepEqual(await stored(), [changed, changed])
        await show()
        for (const bad of ['#0000f,#00ff00', 'inherit', 'var(--missing),red', '[1e999]']) {
            await field('colors').fill(bad)
            await press('Apply')
            assert.deepEqual(await stored(), [changed, changed], bad)
            await show()
        }
        await field('colors').fill('red,blue')
        await press('Apply')
        await show()
        await field('colors').fill('#0000f,blue')
        await press('Apply')
        assert.deepEqual(await stored(), [['red', 'blue'], ['red', 'blue']])
        await page.evaluate(() => window.chart.exportState())
        // The default is a list too, although its metadata is source text.
        await page.evaluate(() => window.chart.data = { panes: [{
            overlays: window.chart.data.panes[0].overlays.filter(ov => !ov.prod), scripts: [{ type: 'Ribbon' }]
        }] })
        await page.evaluate(() => window.settled())
        await show()
        await field('colors').fill('#0000ff')
        await press('Apply')
        await theme('#201010')
        assert.deepEqual(await stored(), [['#0000ff'], ['#0000ff']])
    })

    await t.test('rejects values of the wrong type', async t => {
        const { page, field, theme, show, press } = await open(t, { type: 'Stoch', props: { paramK: 20 } })
        const before = await page.evaluate(() => window.drawn().value)
        await show()
        await field('paramK').fill('abc')
        await field('paramD').fill('x')
        await field('kColor').fill('#00f0f')
        await press('Apply')
        assert.deepEqual(await page.evaluate(() => window.script().props), { paramK: 20 })
        assert.equal(await page.evaluate(() => window.drawn().value), before)
        await theme('#101020')
        assert.equal(await page.evaluate(() => window.drawn().value), before)
        assert.ok(Number.isFinite(before))
    })

    await t.test('writes nothing without an effective edit', async t => {
        const { page, field, show, press, checkSma } =
            await open(t, { type: 'SMA', props: { length: 5, color: '#ff0000' } })
        await page.evaluate(() => {
            window.held = window.script().props
            window.settings = window.script().settings
        })
        for (const values of [[], ['9', '5'], ['']]) {
            await show()
            for (const value of values) await field('length').fill(value)
            await press('Apply')
        }
        assert.deepEqual(await page.evaluate(() => [
            window.script().props === window.held, window.script().settings === window.settings,
            window.script().settings
        ]), [true, true, {}])
        await page.evaluate(async () => {
            window.held.length = 7
            window.chart.update('full')
            await window.settled()
        })
        await checkSma(7, '#ff0000', 'held props')
    })

    await t.test('leaves another chart with the same props object alone', async t => {
        const { page, field, theme, show, press, checkSma } =
            await open(t, { type: 'SMA', props: { length: 5, color: '#ff0000' } })
        const other = () => page.evaluate(() => {
            const ov = window.other.hub.allOverlays().find(ov => ov.prod)
            return { rows: ov?.data.length, first: ov?.data.findIndex(row => Number.isFinite(row[1])),
                color: ov?.props.color, props: window.other.data.panes[0].scripts[0].props }
        })
        await page.evaluate(async () => {
            const { NightVision } = await import('night-vision-ts')
            const target = document.body.appendChild(document.createElement('div'))
            window.other = new NightVision(target, {
                id: 'other', width: 400, height: 200,
                data: { panes: [{ overlays: [{ type: 'Candles', main: true, data: window.sampleRows(120) }],
                    scripts: [{ type: 'SMA', props: window.script().props }] }] }
            })
        })
        await page.waitForFunction(() => window.other.hub.allOverlays().some(ov => ov.prod && ov.data.length === 120))
        const before = await other()
        await show()
        await field('length').fill('20')
        await field('color').fill('#00ff00')
        await press('Apply')
        await theme('#101020')
        await checkSma(20, '#00ff00', 'theme')
        await page.evaluate(async () => {
            window.other.update('full')
            await new Promise(resolve => setTimeout(resolve, 300))
        })
        assert.deepEqual(await other(), before)
        assert.deepEqual(before.props, { length: 5, color: '#ff0000' })
        await page.evaluate(() => window.other.destroy())
    })

    await t.test('draws older saved layouts as before and shows the drawn values', async t => {
        const { field, theme, show, press, checkSma } = await open(t, {
            type: 'SMA', props: { length: 5, color: '#ff0000' },
            settings: { indicatorProps: { length: 30, color: '#0000ff' } }
        })
        await checkSma(5, '#ff0000', 'load')
        await show()
        assert.equal(await field('length').inputValue(), '5')
        assert.equal(await field('color').inputValue(), '#ff0000')
        await press('Apply')
        await theme('#101020')
        await checkSma(5, '#ff0000', 'theme')
    })
})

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
