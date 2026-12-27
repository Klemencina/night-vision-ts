import type { PropMeta } from '../navy/parserInd'

// These built-ins only read OHLCV and their own props, and write to pane.self.
// Review new scripts for shared series, cross-pane output and dependencies first.
export const independent = new Set([
    'ALMA', 'ATR', 'ATRp', 'BB', 'BBW', 'CCI', 'CMO', 'COG', 'DMI', 'EMA', 'HMA',
    'Ichimoku', 'KC', 'KCW', 'MACD', 'MOM', 'Ribbon', 'ROC', 'RSI', 'SAR', 'SMA',
    'Stoch', 'SWMA', 'TSI', 'VWMA', 'WilliamsR'
])

// A retained series keeps its previous buffer length. Coerced or fractional
// indices can then produce different values or errors from a fresh run.
export function safeLookbacks(meta: PropMeta[], props: Record<string, any>, bars: number): boolean {
    return meta.every(({ name, type, def }) => {
        if (!(name in props)) return true
        const value = props[name]
        if (type === 'number') return Number.isFinite(value)
        // Stoch declares its periods with numeric defaults and no explicit type.
        if (type !== 'integer' && !(type === 'string' && typeof def === 'number')) return true
        if (!Number.isSafeInteger(value)) return false
        if (name === 'prec') return value >= 0 && value <= 100
        return name === 'zIndex' || value > 0 && value <= bars
    })
}
