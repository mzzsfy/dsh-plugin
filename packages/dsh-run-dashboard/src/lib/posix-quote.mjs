export const posixQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`
