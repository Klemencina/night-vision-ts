// Tells whether all indicators of the worker are the ones shipped with the library.
// Kept here because scripts can reach & change everything in the script engine

import { SOURCES } from './columnKernels'

let builtIns = new Set<string>()
let onlyBuiltIns = true

type Code = Record<string, string | undefined>

/**
 * Set names of the uploaded indicators that are shipped with the library. One with
 * an unknown text counts as custom, as it was not checked what it does
 */
export function setBuiltIns(names: string[] = [], scripts: Record<string, { code: Code }> = {}): void {
    builtIns = new Set(names.filter(x =>
        Object.hasOwn(SOURCES, x) && SOURCES[x] === sourceHash(scripts[x].code)))
}

/** Hash of all parsed sections, the same as in SOURCES if the script was checked */
export function sourceHash({ init, update, post }: Code): string {
    const text = [init, update, post].map(x => x || '').join('\n[]\n').replace(/\r/g, '')
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
    return `${text.length}-${(hash >>> 0).toString(16)}`
}

/**
 * Check indicators of the chart before running any of their code. A custom one can
 * change prices, functions of the worker or other scripts, so the first one turns
 * columns off for the lifetime of the worker
 */
export function checkScripts(scripts: { type: string }[]): void {
    onlyBuiltIns &&= scripts.every(x => builtIns.has(x.type))
}

/** No custom indicator has been on the chart so far */
export function onlyShippedScripts(): boolean {
    return onlyBuiltIns
}
