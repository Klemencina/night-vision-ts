import { describe, expect, it } from 'vitest'
import Events from '../../src/core/events'
import Crosshair from '../../src/core/primitives/crosshair'
import Grid from '../../src/core/primitives/grid'
import { fastSma } from '../../src/core/primitives/navyLib/helperFns'
import avgVolume from '../../src/core/primitives/navyLib/avgVolume'
import layoutCnv from '../../src/core/primitives/navyLib/layoutCnvFast'

describe('pane layer subscriptions', () => {
    for (const [Primitive, event] of [[Crosshair, 'show-crosshair'], [Grid, 'show-grid']] as const) {
        it(`keeps ${event} listeners independent across panes and replacements`, () => {
            const id = `primitive-${event}`
            const events = Events.instance(id)
            const first = new Primitive('0', id)
            const second = new Primitive('0', id)
            const otherChart = new Primitive('0', id + '-other')

            events.emit(event, false)
            expect(first.show).toBe(false)
            expect(second.show).toBe(false)
            expect(otherChart.show).toBe(true)

            first.destroy()
            const replacement = new Primitive('0', id)
            first.destroy()
            events.emit(event, true)
            expect(first.show).toBe(false)
            expect(second.show).toBe(true)
            events.emit(event, false)
            expect(replacement.show).toBe(false)
            expect(second.show).toBe(false)

            second.destroy()
            replacement.destroy()
            otherChart.destroy()
            Events.release(id)
            Events.release(id + '-other')
        })
    }
})

describe('candle volume layout', () => {
    function makeLayout(volumes: number[]) {
        const data = volumes.map((volume, i) => [i * 60000, 100, 102, 98, i ? 99 : 101, volume])
        return layoutCnv({
            props: { config: { CANDLEW: 0.6, VOLSCALE: 0.2 }, interval: 60000 },
            data,
            dataSubset: data,
            layout: {
                ti2x: t => t / 600,
                height: 300,
                scaleSpecs: { log: false },
                A: -10,
                B: 1200,
                pxStep: 100
            },
            view: { i1: 0, i2: data.length - 1 }
        })
    }

    it('draws zero-height bars when every visible volume is zero', () => {
        const layout = makeLayout([0, 0])
        expect(layout.volScale).toBe(0)
        expect(layout.upVolbars[0].h).toBe(0)
        expect(layout.dwVolbars[0].h).toBe(0)
        expect(layout.upBodies[0]).toMatchObject({ o: 200, h: 180, l: 220, c: 190 })
        expect(layout.dwBodies[0]).toMatchObject({ o: 200, h: 180, l: 220, c: 210 })
    })
})

describe('volume average', () => {
    it('draws the same window and preceding point as the public SMA helper', () => {
        const data = [1, 4, 7, 10, 4, 1, 7].map((volume, i) => [i * 60000, volume])
        const view = { i1: 4, i2: 6 }
        const points: number[][] = []
        const ctx = {
            beginPath() {},
            lineTo(x: number, y: number) { points.push([x, y]) },
            stroke() {}
        } as CanvasRenderingContext2D
        const core = {
            data, view, dataSubset: data.slice(4), props: { config: { VOLSCALE: 0.5 } },
            layout: { height: 100, ti2x: (t: number) => t / 60000 }
        }
        const props = { avgVolumeSMA: 3, colorAvgVol: '#ffffff' }
        avgVolume(ctx, core, props, { volScale: 2 }, 1)
        const sma = fastSma(data, 1, view.i1, view.i2, 3)
        expect(sma).toEqual([[180000, 7], [240000, 7], [300000, 5], [360000, 4]])
        expect(points).toEqual(sma.map(([time, value]) => [time / 60000, 100 - 2 * value]))
    })
})
