'use strict';

/**
 * Zero-dependency OOXML (.xlsx) spreadsheet parser using Node's built-in `zlib`.
 * Supports standard Excel workbooks (.xlsx):
 * - ZIP End-of-Central-Directory & Central Directory parsing (stored & deflate)
 * - Zip-bomb / decompression size protection
 * - xl/sharedStrings.xml, inlineStr, numeric, boolean, and date serial cells
 * - Resolves the first worksheet via xl/workbook.xml + xl/_rels/workbook.xml.rels
 */

const zlib = require('node:zlib');

const MAX_COMPRESSED_BYTES = 5 * 1024 * 1024; // 5 MB upload cap
const MAX_DECOMPRESSED_ENTRY_BYTES = 12 * 1024 * 1024; // 12 MB per XML entry
const MAX_TOTAL_DECOMPRESSED_BYTES = 24 * 1024 * 1024; // 24 MB total cap
const MAX_ZIP_ENTRIES = 200;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function unzipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid XLSX file: file is too small.');
  }
  if (buf.length > MAX_COMPRESSED_BYTES) {
    throw new Error('XLSX file exceeds the 5 MB size limit.');
  }
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error('Invalid XLSX file: missing ZIP header.');
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error('Invalid XLSX archive: missing central directory.');
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error('XLSX archive contains too many entries.');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Corrupt XLSX archive: central directory out of bounds.');
  }

  const entries = new Map();
  let offset = cdOffset;
  let totalDecompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Corrupt XLSX archive: invalid central directory entry.');
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const fileName = buf.toString('utf8', offset + 46, offset + 46 + nameLen).replace(/^\/+/, '');
    offset += 46 + nameLen + extraLen + commentLen;

    // Only extract XML / rels files we actually need
    if (!/\.(xml|rels)$/i.test(fileName)) continue;
    if (uncompSize > MAX_DECOMPRESSED_ENTRY_BYTES) {
      throw new Error(`XLSX entry "${fileName}" exceeds maximum allowed size.`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Corrupt XLSX archive: invalid local file header.');
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error('Corrupt XLSX archive: entry data out of bounds.');
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let contentBuf;
    if (method === 0) {
      contentBuf = rawSlice;
    } else if (method === 8) {
      contentBuf = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_DECOMPRESSED_ENTRY_BYTES });
    } else {
      throw new Error(`Unsupported XLSX compression method (${method}).`);
    }

    totalDecompressed += contentBuf.length;
    if (totalDecompressed > MAX_TOTAL_DECOMPRESSED_BYTES) {
      throw new Error('XLSX decompressed content exceeds safety limit.');
    }
    entries.set(fileName, contentBuf.toString('utf8'));
  }

  return entries;
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function excelSerialToIsoDate(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 1 || n > 2958465) return String(serial);
  // Excel epoch: 1899-12-30 (accounting for Excel's 1900 leap-year bug)
  const utcDays = Math.floor(n) - 25569;
  const d = new Date(utcDays * 86400 * 1000);
  if (Number.isNaN(d.getTime())) return String(serial);
  return d.toISOString().slice(0, 10);
}

function parseDateStyleIndices(stylesXml) {
  const dateStyleIndexes = new Set();
  if (!stylesXml) return dateStyleIndexes;

  // Built-in Excel date numFmtIds: 14-22, 27-36, 45-47, 50-58
  const builtInDateIds = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  const customDateIds = new Set();

  const numFmtRe = /<numFmt\b([^>]*)\/?>(?:<\/numFmt>)?/g;
  let m;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = m[1];
    const idMatch = attrs.match(/\bnumFmtId="(\d+)"/);
    const codeMatch = attrs.match(/\bformatCode="([^"]*)"/);
    if (idMatch && codeMatch) {
      const code = decodeXmlEntities(codeMatch[1]).replace(/"[^"]*"/g, '').toLowerCase();
      if (/[ymd]/.test(code) && !/\[h\]/.test(code)) {
        customDateIds.add(Number(idMatch[1]));
      }
    }
  }

  const cellXfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (cellXfsMatch) {
    const xfRe = /<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/g;
    let idx = 0;
    while ((m = xfRe.exec(cellXfsMatch[1])) !== null) {
      const numFmtMatch = m[1].match(/\bnumFmtId="(\d+)"/);
      if (numFmtMatch) {
        const fid = Number(numFmtMatch[1]);
        if (builtInDateIds.has(fid) || customDateIds.has(fid)) {
          dateStyleIndexes.add(idx);
        }
      }
      idx++;
    }
  }

  return dateStyleIndexes;
}

function parseSharedStrings(xml) {
  const strings = [];
  if (!xml) return strings;
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      text += decodeXmlEntities(tm[1]);
    }
    strings.push(text);
  }
  return strings;
}

function resolveFirstSheet(entries) {
  let sheetName = 'Sheet1';
  let sheetPath = 'xl/worksheets/sheet1.xml';

  const wbXml = entries.get('xl/workbook.xml');
  const relsXml = entries.get('xl/_rels/workbook.xml.rels');

  if (wbXml) {
    const sheetMatch = wbXml.match(/<sheet\b([^>]*)\/?>(?:<\/sheet>)?/);
    if (sheetMatch) {
      const attrs = sheetMatch[1];
      const nameM = attrs.match(/\bname="([^"]*)"/);
      const ridM = attrs.match(/\br:id="([^"]*)"/);
      if (nameM) sheetName = decodeXmlEntities(nameM[1]);
      if (ridM && relsXml) {
        const rid = ridM[1];
        const relRe = /<Relationship\b([^>]*)\/?>(?:<\/Relationship>)?/g;
        let rm;
        while ((rm = relRe.exec(relsXml)) !== null) {
          const idM = rm[1].match(/\bId="([^"]*)"/);
          const tgtM = rm[1].match(/\bTarget="([^"]*)"/);
          if (idM && idM[1] === rid && tgtM) {
            let target = tgtM[1].replace(/^\/+/, '');
            if (!target.startsWith('xl/')) target = `xl/${target}`;
            sheetPath = target;
            break;
          }
        }
      }
    }
  }

  if (!entries.has(sheetPath)) {
    const fallback = [...entries.keys()].find(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
    if (fallback) sheetPath = fallback;
  }

  return { sheetName, sheetXml: entries.get(sheetPath) || null };
}

function parseSheetGrid(sheetXml, sharedStrings, dateStyleIndexes) {
  const grid = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;

  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowContent = rm[1];
    const rowCells = [];
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let fallbackCol = 0;

    while ((cm = cellRe.exec(rowContent)) !== null) {
      const attrs = cm[1];
      const inner = cm[2] || '';
      const refM = attrs.match(/\br="([A-Za-z]+\d+)"/);
      const typeM = attrs.match(/\bt="([^"]*)"/);
      const styleM = attrs.match(/\bs="(\d+)"/);

      const colIdx = refM ? colRefToIndex(refM[1]) : fallbackCol;
      fallbackCol = colIdx + 1;
      const cellType = typeM ? typeM[1] : '';
      const styleIdx = styleM ? Number(styleM[1]) : -1;

      let value = '';
      if (cellType === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(inner)) !== null) value += decodeXmlEntities(tm[1]);
      } else {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawVal = vM ? decodeXmlEntities(vM[1]) : '';
        if (cellType === 's') {
          const idx = Number(rawVal);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else if (cellType === 'b') {
          value = rawVal === '1' ? 'true' : 'false';
        } else if (cellType === 'str' || cellType === 'e') {
          value = rawVal;
        } else if (rawVal !== '' && dateStyleIndexes.has(styleIdx)) {
          value = excelSerialToIsoDate(rawVal);
        } else {
          value = rawVal;
        }
      }

      rowCells[colIdx] = String(value).trim();
    }

    if (rowCells.some(c => c !== undefined && c !== '')) {
      grid.push(rowCells);
    }
  }

  return grid;
}

/**
 * Parses an XLSX Buffer into `{ sheetName, headers, rows }`.
 */
function parseXlsxBuffer(buffer, maxRows = 300) {
  const entries = unzipEntries(buffer);
  const { sheetName, sheetXml } = resolveFirstSheet(entries);
  if (!sheetXml) {
    throw new Error('Could not locate a worksheet inside the XLSX file.');
  }

  const sharedStrings = parseSharedStrings(entries.get('xl/sharedStrings.xml'));
  const dateStyleIndexes = parseDateStyleIndices(entries.get('xl/styles.xml'));
  const grid = parseSheetGrid(sheetXml, sharedStrings, dateStyleIndexes);

  if (grid.length < 2) {
    return { sheetName, headers: [], rows: [] };
  }

  const rawHeaders = grid[0].map((h, i) => {
    const clean = String(h || '').trim().toLowerCase().replace(/\s+/g, '_');
    return clean || `col_${i + 1}`;
  });

  const rows = [];
  for (let i = 1; i < grid.length && rows.length < maxRows; i++) {
    const cells = grid[i];
    const obj = {};
    let nonEmpty = false;
    for (let c = 0; c < rawHeaders.length; c++) {
      const val = cells[c] !== undefined ? String(cells[c]).trim() : '';
      if (val !== '') nonEmpty = true;
      obj[rawHeaders[c]] = val;
    }
    if (nonEmpty) rows.push(obj);
  }

  return { sheetName, headers: rawHeaders, rows };
}

function parseXlsxBase64(base64Str, maxRows = 300) {
  if (typeof base64Str !== 'string' || !base64Str.trim()) {
    throw new Error('XLSX file data is required.');
  }
  const clean = base64Str.replace(/^data:[^;]+;base64,/, '').trim();
  if (clean.length > Math.ceil(MAX_COMPRESSED_BYTES * 1.4)) {
    throw new Error('XLSX file exceeds the 5 MB size limit.');
  }
  const buf = Buffer.from(clean, 'base64');
  return parseXlsxBuffer(buf, maxRows);
}

module.exports = {
  parseXlsxBuffer,
  parseXlsxBase64
};
