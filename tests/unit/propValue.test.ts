import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { formatProp, parseProp } from '../../src/core/propValue'
import ParserIND from '../../src/core/navy/parserInd'

const meta = (def: unknown, type = 'string') => ({ name: 'x', type, def })

describe('settings window values', () => {
    // The test DOM has no CSS colour parser.
    beforeAll(() => vi.stubGlobal('CSS', {
        supports: (_: string, value: string) => /^(#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(rgb|hsl)a?\([^)]+\)|red|tan)$/i.test(value)
    }))
    afterAll(() => vi.unstubAllGlobals())

    it('parses lists into the type of their items', () => {
        const colors = ['#ff0000', '#00ff00']
        const list = meta('["#3aaaf4ee"]', 'array')
        expect(parseProp('#0000ff, #00ff00', colors, list)).toEqual(['#0000ff', '#00ff00'])
        expect(parseProp('rgba(1, 2, 3, 0.5),#fff', colors, list)).toEqual(['rgba(1, 2, 3, 0.5)', '#fff'])
        expect(parseProp('["#0000ff"]', colors, list)).toEqual(['#0000ff'])
        expect(parseProp('#0000ff', undefined, list)).toEqual(['#0000ff'])
        expect(parseProp('1, 2.5', [3], list)).toEqual([1, 2.5])
        expect(parseProp('1,a', [], list)).toEqual([1, 'a'])
        expect(parseProp('foo,tan', ['red', 'tan'], meta([]))).toEqual(['foo', 'tan'])
        expect(parseProp('[]', colors, list)).toEqual([])
        for (const bad of ['', '#0000f', '#fff,', 'rgb(1,2', '["#fff"', '[1]', '{}']) {
            expect(parseProp(bad, colors, list), bad).toBeUndefined()
        }
        expect(parseProp('1,x', [3], list)).toBeUndefined()
        // Text saved by an older version, a default cut off by the parser, and a text default
        expect(parseProp('#fff,#000', '#f00,#000', list)).toEqual(['#fff', '#000'])
        expect(parseProp('#fff', undefined, meta("['#f00'"))).toEqual(['#fff'])
        expect(parseProp('x', undefined, meta('[close]'))).toBe('x')
    })

    it('shows lists as text which parses back', () => {
        for (const list of [['#f00', 'rgb(1, 2, 3)'], [1, 2], [], ['a,b', 'c'], [' a'], ['1', 'x'], [[1, 2], [3]], [true]]) {
            expect(parseProp(formatProp(list), list, meta(undefined, 'array'))).toEqual(list)
        }
        expect(formatProp(['#f00', '#0f0'])).toBe('#f00,#0f0')
        expect(formatProp({ a: 1 })).toBe('{"a":1}')
        expect(parseProp('x', { a: 1 }, meta('x'))).toBeUndefined()
        expect(formatProp('text')).toBe('text')
    })

    it('rejects text for numbers and booleans', () => {
        expect(parseProp('30', undefined, meta(14))).toBe(30)
        expect(parseProp('30', '20', meta(14))).toBe(30)
        for (const bad of ['abc', '', ' ', '5x', 'Infinity']) {
            expect(parseProp(bad, 20, meta(14)), bad).toBeUndefined()
        }
        expect(parseProp(NaN, 5, meta(14, 'integer'))).toBeUndefined()
        expect(parseProp('false', undefined, meta(true, 'boolean'))).toBe(false)
        expect(parseProp('no', undefined, meta(true, 'boolean'))).toBeUndefined()
        expect(parseProp('#0000f', '#fff', meta('#fff', 'Color'))).toBeUndefined()
    })

    it('accepts text where the current value or default is text', () => {
        expect(parseProp('auto', 5, meta('auto'))).toBe('auto')
        expect(parseProp('7', 5, meta('auto'))).toBe(7)
        expect(parseProp('close * 2', 'close', meta(14))).toBe('close * 2')
        expect(parseProp('BTC', undefined, meta(false, 'string|boolean'))).toBe('BTC')
        expect(parseProp('', '$', meta('$'))).toBe('')
        expect(parseProp('x', undefined, meta(undefined))).toBe('x')
    })

    it('keeps the type of every prop of the built-in indicators', () => {
        const root = 'src/scripts/indicators/'
        let count = 0
        for (const file of readdirSync(root)) {
            const source = readFileSync(root + file, 'utf8').split(/\[INDICATOR [^\]]*\]/)[1]
            for (const prop of new ParserIND('name=x', source).propsMeta) {
                // The window hides these. Their defaults can be code.
                if (['prec', 'zIndex', 'fixedMin', 'fixedMax'].includes(prop.name)) continue
                count++
                const value = prop.type === 'array' ? JSON.parse(prop.def) : prop.def
                const label = `${file} ${prop.name}`
                expect(parseProp(String(formatProp(value)), undefined, prop), label).toEqual(value)
                expect(parseProp('abc', undefined, prop), label).toBeUndefined()
                expect(parseProp('abc', value, prop), label).toBeUndefined()
            }
        }
        expect(count).toBeGreaterThan(50)
    })
})
