/**
 * A small .xlsx writer for the page's exports, no library: the workbook's XML
 * parts in a zip stored without compression.
 *
 * A sheet is `{ name, columns, rows }`: `columns` the header texts, `rows`
 * arrays of cells. A cell is a string, a number, null (empty), or
 * `{ value, tone, format }`: `tone` one of error / success / warn / muted
 * colors its text, `format` 'percent' shows a number as a signed percent.
 * Every sheet has its header row bold, frozen and with Excel's filter on it,
 * and columns as wide as their longest text.
 */

const TONES = { error: 'FFD92D20', success: 'FF15803D', warn: 'FFB45309', muted: 'FF8A8F98' }
const PERCENT = '+0.0%;-0.0%;0.0%'
const MAX_TEXT = 32767

const escapeXml = text => String(text)
  // Control characters other than tab and line breaks aren't allowed in XML.
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A column's letters: 0 → A, 26 → AA. */
function columnName(index) {
  let name = ''
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name
  return name
}

/** A sheet name Excel takes: no []:*?/\, at most 31 characters, unique in the workbook. */
function sheetNames(sheets) {
  const taken = new Set()
  return sheets.map(sheet => {
    const base = String(sheet.name || 'Sheet').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet'
    let name = base
    for (let index = 2; taken.has(name.toLowerCase()); index += 1) name = `${base.slice(0, 31 - String(index).length - 1)} ${index}`
    taken.add(name.toLowerCase())
    return name
  })
}

/** The styles cells use, made as they are asked for; 0 is the default. */
function styleBook() {
  const fonts = ['<font><sz val="11"/><name val="Calibri"/></font>', '<font><b/><sz val="11"/><name val="Calibri"/></font>']
  const fontOf = new Map([['', 0], ['bold', 1]])
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']
  const xfOf = new Map([['||', 0]])
  const font = tone => {
    if (!fontOf.has(tone)) {
      fontOf.set(tone, fonts.length)
      fonts.push(`<font><color rgb="${TONES[tone]}"/><sz val="11"/><name val="Calibri"/></font>`)
    }
    return fontOf.get(tone)
  }
  return {
    /** The style of a header (`head`) or a cell of some tone and format. */
    of({ head = false, tone = '', format = '' }) {
      const key = `${head ? 'head' : ''}|${TONES[tone] ? tone : ''}|${format}`
      if (!xfOf.has(key)) {
        const fontId = head ? 1 : TONES[tone] ? font(tone) : 0
        const fillId = head ? 2 : 0
        const numFmtId = format === 'percent' ? 164 : 0
        xfOf.set(key, xfs.length)
        xfs.push(`<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${numFmtId ? ' applyNumberFormat="1"' : ''}/>`)
      }
      return xfOf.get(key)
    },
    xml: () => [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      `<numFmts count="1"><numFmt numFmtId="164" formatCode="${escapeXml(PERCENT)}"/></numFmts>`,
      `<fonts count="${fonts.length}">${fonts.join('')}</fonts>`,
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEEF0F3"/><bgColor indexed="64"/></patternFill></fill></fills>',
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
      `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>`,
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
      '</styleSheet>',
    ].join(''),
  }
}

/** How wide a text shows, a CJK character counting as two. */
const textWidth = text => [...String(text)].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)

function cellXml(ref, cell, styles, head = false) {
  const plain = cell !== null && typeof cell === 'object' ? cell : { value: cell }
  const { value } = plain
  if (value === null || value === undefined || value === '') return ''
  const style = styles.of({ head, tone: plain.tone, format: plain.format })
  const s = style ? ` s="${style}"` : ''
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`
  const text = String(value).slice(0, MAX_TEXT)
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
}

function sheetXml({ columns, rows }, styles) {
  const lines = [columns, ...rows]
  const widths = columns.map((_, index) => Math.min(60, Math.max(6, ...lines.map(line => {
    const cell = line[index]
    const value = cell !== null && typeof cell === 'object' ? cell.value : cell
    return value === null || value === undefined ? 0 : Math.max(...String(value).split('\n').map(textWidth))
  })) + 2))
  const last = `${columnName(Math.max(columns.length - 1, 0))}${lines.length}`
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    `<dimension ref="A1:${last}"/>`,
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
    '<sheetFormatPr defaultRowHeight="15"/>',
    columns.length ? `<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>` : '',
    '<sheetData>',
    ...lines.map((line, at) => `<row r="${at + 1}">${line.map((cell, index) => cellXml(`${columnName(index)}${at + 1}`, cell, styles, at === 0)).join('')}</row>`),
    '</sheetData>',
    columns.length ? `<autoFilter ref="A1:${last}"/>` : '',
    '</worksheet>',
  ].join('')
}

// ---------------------------------------------------------------- zip

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Files (`{ name, text }`) in a zip, stored as they are. */
function zip(files, now = new Date()) {
  const encoder = new TextEncoder()
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  const parts = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = encoder.encode(file.name)
    const data = encoder.encode(file.text)
    const crc = crc32(data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, data.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true)
    parts.push(new Uint8Array(local.buffer), name, data)
    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true)
    entry.setUint16(4, 20, true)
    entry.setUint16(6, 20, true)
    entry.setUint16(8, 0x0800, true)
    entry.setUint16(12, time, true)
    entry.setUint16(14, date, true)
    entry.setUint32(16, crc, true)
    entry.setUint32(20, data.length, true)
    entry.setUint32(24, data.length, true)
    entry.setUint16(28, name.length, true)
    entry.setUint32(42, offset, true)
    central.push(new Uint8Array(entry.buffer), name)
    offset += 30 + name.length + data.length
  }
  const size = central.reduce((sum, part) => sum + part.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, size, true)
  end.setUint32(16, offset, true)
  return [...parts, ...central, new Uint8Array(end.buffer)]
}

/** The workbook's bytes, as parts for a Blob. */
export function xlsxParts(sheets) {
  const styles = styleBook()
  const names = sheetNames(sheets)
  // The sheets first: they ask for the styles they use.
  const sheetFiles = sheets.map((sheet, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, text: sheetXml(sheet, styles) }))
  // Excel's filter on each sheet's header row is a hidden defined name.
  const filters = sheets.map((sheet, index) => (sheet.columns.length ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">'${escapeXml(names[index].replace(/'/g, "''"))}'!$A$1:$${columnName(sheet.columns.length - 1)}$${sheet.rows.length + 1}</definedName>` : '')).join('')
  return zip([
    {
      name: '[Content_Types].xml',
      text: [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
        ...sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`),
        '</Types>',
      ].join(''),
    },
    {
      name: '_rels/.rels',
      text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      text: [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
        `<sheets>${names.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets>`,
        filters ? `<definedNames>${filters}</definedNames>` : '',
        '</workbook>',
      ].join(''),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      text: [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
        ...sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`),
        `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
        '</Relationships>',
      ].join(''),
    },
    ...sheetFiles,
    { name: 'xl/styles.xml', text: styles.xml() },
  ])
}

/** Save the workbook as `filename` through the browser's download. */
export function downloadXlsx(filename, sheets) {
  const blob = new Blob(xlsxParts(sheets), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
