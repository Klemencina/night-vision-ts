import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { formatProp, parseProp, sameProp } from '../../src/core/propValue'
import ParserIND from '../../src/core/navy/parserInd'

const meta = (def: unknown, type = 'string') => ({ name: 'x', type, def })

describe('settings window values', () => {
    // The test DOM has no canvas. Like the real one, this keeps the previous
    // colour when it cannot draw the next. The browser tests use the real one.
    beforeAll(() => {
        let color = '#000000'
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            get fillStyle() { return color },
            set fillStyle(value: string) {
                if (/^(#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(rgb|hsl)a?\([^)]+\)|red|tan|blue)$/i.test(value.trim())) color = value
            }
        } as unknown as RenderingContext)
    })
    afterAll(() => vi.restoreAllMocks())

    it('parses lists into the type of their items', () => {
        const colors = ['#ff0000', '#00ff00']
        const list = meta('["#3aaaf4ee"]', 'array')
        expect(parseProp('#0000ff, #00ff00', colors, list)).toEqual(['#0000ff', '#00ff00'])
        expect(parseProp('rgba(1, 2, 3, 0.5),#fff', colors, list)).toEqual(['rgba(1, 2, 3, 0.5)', '#fff'])
        expect(parseProp('["#0000ff"]', colors, list)).toEqual(['#0000ff'])
        expect(parseProp('#0000ff', undefined, list)).toEqual(['#0000ff'])
        expect(parseProp('1, 2.5', [3], list)).toEqual([1, 2.5])
        expect(parseProp('1,a', [], meta(undefined, 'array'))).toEqual([1, 'a'])
        expect(parseProp('foo,tan', ['bar', 'tan'], meta([]))).toEqual(['foo', 'tan'])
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

    it('rejects colours the canvas cannot draw', () => {
        const list = meta('["#3aaaf4ee"]', 'array')
        for (const bad of ['#0000f,blue', 'inherit,blue', 'var(--missing),blue', '["red","x"]']) {
            expect(parseProp(bad, ['red', 'blue'], list), bad).toBeUndefined()
        }
        expect(parseProp('tan,#00f', ['red', 'blue'], list)).toEqual(['tan', '#00f'])
        // An empty list takes its example from the default
        expect(parseProp('#0000f', [], list)).toBeUndefined()
        for (const bad of ['inherit', 'var(--missing)', '#0000f', '']) {
            expect(parseProp(bad, '#fff', meta('#fff', 'color')), bad).toBeUndefined()
            expect(parseProp(bad, undefined, meta(undefined, 'Color')), bad).toBeUndefined()
        }
        expect(parseProp(' red ', '#fff', meta('#fff', 'color'))).toBe('red')
    })

    it('rejects values which JSON changes', () => {
        for (const bad of ['[1e999]', '[[1,[-1e999]]]', '[{"a":1e999}]', '[-0]']) {
            expect(parseProp(bad, [], meta(undefined, 'array')), bad).toBeUndefined()
        }
        expect(parseProp('[[1]]', [[2]], meta(undefined, 'array'))).toEqual([[1]])
        expect(parseProp('[[1e999]]', [[2]], meta(undefined, 'array'))).toBeUndefined()
        expect(parseProp(Infinity, 5, meta(14, 'number'))).toBeUndefined()
    })

    it('keeps the types written in a JSON list without example items', () => {
        const list = meta(undefined, 'array')
        expect(parseProp('["1","false","abc"]', [], list)).toEqual(['1', 'false', 'abc'])
        expect(parseProp('[1,"1",true]', undefined, list)).toEqual([1, '1', true])
        expect(parseProp('["1"]', [5], list)).toEqual([1])
    })

    it('uses the declared type without a current value or default', () => {
        expect(parseProp('false', undefined, meta(undefined, 'boolean'))).toBe(false)
        expect(parseProp('no', undefined, meta(undefined, 'boolean'))).toBeUndefined()
        expect(parseProp('5', undefined, meta(undefined, 'number'))).toBe(5)
        expect(parseProp('x', undefined, meta(undefined, 'integer'))).toBeUndefined()
        expect(parseProp('false', undefined, meta(undefined, 'string|boolean'))).toBe(false)
        expect(parseProp('x', undefined, meta(undefined, 'select'))).toBe('x')
    })

    it('does not mistake text for a missing value', () => {
        expect(parseProp('undefined', undefined, meta(undefined))).toBe('undefined')
        expect(sameProp(undefined, 'undefined')).toBe(false)
        expect(sameProp(null, 'null')).toBe(false)
        expect(sameProp('a', 'a')).toBe(true)
        expect(sameProp([1, 2], [1, 2])).toBe(true)
        expect(sameProp([1, 2], [1, 3])).toBe(false)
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
