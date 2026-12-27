// These built-ins only read OHLCV and their own props, and write to pane.self.
// Review new scripts for shared series, cross-pane output and dependencies first.
export const independent = new Set([
    'ALMA', 'ATR', 'ATRp', 'BB', 'BBW', 'CCI', 'CMO', 'COG', 'DMI', 'EMA', 'HMA',
    'Ichimoku', 'KC', 'KCW', 'MACD', 'MOM', 'Ribbon', 'ROC', 'RSI', 'SAR', 'SMA',
    'Stoch', 'SWMA', 'TSI', 'VWMA', 'WilliamsR'
])
