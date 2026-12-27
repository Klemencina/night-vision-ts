// Finds the props which can change without recalculating an indicator.
// The answer comes from the source which the worker executes. Any syntax
// outside this narrow form returns undefined and keeps the full calculation.
// This is not a sandbox. The patterns suit shipped sources, and the worker
// never gets here once a custom source was loaded.

interface Code {
    init?: string
    update?: string
    post?: string
}

const ALIAS = /^\s*let \$ = \$props\s*$/m
const READS = /\$(?:props)?\.(\w+)/g
const STRINGS = /(['"`])[^'"`$\\\n]*\1/g
// prop() declarations with literal defaults, then one this.specs literal
const INIT = /^\s*(?:prop\('\w+', \{[^{}$()=`]*(?:autoPrec\(\))?\s*\}\)\s*)*this\.specs = (\{[^]*\})\s*$/
// The last statement draws the only overlay and is the only use of the specs
const UPDATE = /^([^]*\n|)\s*[A-Z]\w*\(([^\n]*), this\.specs\)\s*$/
// Other overlays, dynamic access to props or the environment, and functions
// which have an effect or a result beyond the numbers of this overlay
const UNSAFE = new RegExp([
    /['"`\\$]|\/[/*]/,
    /\b[A-Z]\w*\s*\(/,
    /\b(?:this|self|globalThis|window|se|shared|data|pane|eval|Function|import|arguments)\b/,
    /\b(?:prop|settings|modify|signal|signalif|chart|view|sym|sample|now|onclose|buffsize|random)\b/
].map(x => x.source).join('|'))

function reads(src: string): Set<string> {
    return new Set(Array.from(src.matchAll(READS), m => m[1]))
}

export function displayProps(code: Code): Set<string> | undefined {
    if (code.post?.trim()) return
    const specs = INIT.exec((code.init || '').replace(ALIAS, ''))?.[1]
    const update = UPDATE.exec((code.update || '').replace(ALIAS, ''))
    if (!specs || !update) return
    // Every value is a string, a prop, or a nested list of them.
    const shape = specs.replace(STRINGS, '0').replace(READS, '0').replace(/\w+\s*:/g, '')
    if (/[^\s0,{}[\]]/.test(shape)) return
    const body = update[1] + update[2]
    if (UNSAFE.test(body.replace(READS, '0'))) return
    const calculation = reads(body)
    return new Set([...reads(specs)].filter(name => !calculation.has(name)))
}

const scalar = (value: unknown) => value === null || typeof value !== 'object'

// True when no changed value can reach the calculation.
export function onlyDisplay(code: Code, props: Record<string, unknown>, delta: Record<string, unknown>): boolean {
    const display = displayProps(code)
    if (!display) return false
    const source = `${code.init}\n${code.update}`
    return Object.keys(delta).every(key =>
        scalar(delta[key]) && scalar(props[key]) && (
            Object.hasOwn(props, key) && Object.is(props[key], delta[key]) ||
            display.has(key) || !source.includes(key)))
}
