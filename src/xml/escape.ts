export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/**
 * ` name="value"`, in single quotes when the value holds double quotes, so JSON needs no
 * escaping. A literal tab or line break is escaped, as XML parsers turn one into a space.
 */
export function xmlAttribute(name: string, value: string): string {
  const quote = value.includes('"') ? "'" : '"'
  const escaped = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replaceAll(quote, quote === '"' ? "&quot;" : "&apos;")
    .replace(/[\t\n\r]/g, (char) => `&#${char.charCodeAt(0)};`)
  return ` ${name}=${quote}${escaped}${quote}`
}
