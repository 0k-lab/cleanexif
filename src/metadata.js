import ExifReader from 'exifreader';

async function readMetadata(blob) {
  const buffer = await blob.arrayBuffer();
  let tags = [];
  let readerMessage = '';

  try {
    const parsed = await ExifReader.load(buffer, {
      expanded: true,
      includeUnknown: true,
    });
    tags = flattenExifReaderTags(parsed);
  } catch (error) {
    const message = normalizeReaderMessage(error);
    if (message) {
      readerMessage = message;
    }
  }

  const supplementalTags = readSupplementalMetadata(buffer);
  const allTags = mergeTags([...tags, ...supplementalTags]);
  return {
    tags: allTags.filter(isUsefulMetadataTag),
    technicalTags: allTags.filter(isTechnicalMetadataTag),
    readerMessage,
  };
}

function flattenExifReaderTags(data) {
  const tags = [];
  walkExifNode(data, [], tags);
  return tags;
}

function walkExifNode(node, path, tags) {
  if (node == null) return;

  if (isExifTagObject(node)) {
    const source = sourceFromPath(path);
    const name = path[path.length - 1] || 'Metadata';
    tags.push({
      source,
      name,
      value: stringifyValue(displayTagValue(source, name, node)),
      rawValue: stringifyValue(node.value),
    });
    return;
  }

  if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
    if (path.length) {
      tags.push({
        source: sourceFromPath(path),
        name: path[path.length - 1],
        value: stringifyValue(node),
        rawValue: stringifyValue(node),
      });
    }
    return;
  }

  if (Array.isArray(node)) {
    if (path.length && node.length && node.every((item) => typeof item !== 'object')) {
      tags.push({
        source: sourceFromPath(path),
        name: path[path.length - 1],
        value: stringifyValue(node),
        rawValue: stringifyValue(node),
      });
    }
    return;
  }

  if (typeof node !== 'object') {
    if (path.length) {
      tags.push({
        source: sourceFromPath(path),
        name: path[path.length - 1],
        value: stringifyValue(node),
        rawValue: stringifyValue(node),
      });
    }
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === 'thumbnail' || key === 'Thumbnail') continue;
    walkExifNode(value, [...path, key], tags);
  }
}

function isExifTagObject(value) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ('value' in value || 'description' in value) &&
    !('tags' in value)
  );
}

function displayTagValue(source, name, tag) {
  if (source === 'JFIF' && name === 'JFIF Version' && Number.isFinite(tag.value)) {
    const major = Math.floor(tag.value / 256);
    const minor = tag.value % 256;
    return `${major}.${String(minor).padStart(2, '0')}`;
  }

  return tag.description ?? tag.value;
}

function readSupplementalMetadata(buffer) {
  const bytes = new Uint8Array(buffer);
  return [
    ...readPngTextMetadata(bytes),
    ...readPngC2paMetadata(bytes),
    ...readJpegStructuralMetadata(bytes),
    ...readJpegSupplementalMetadata(bytes),
    ...readWebpSupplementalMetadata(bytes),
    ...readGifComments(bytes),
  ];
}

function readPngTextMetadata(bytes) {
  if (!hasBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return [];
  }

  const tags = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) break;

    if (type === 'tEXt') {
      const separator = indexOfByte(bytes, 0, start, end);
      if (separator > start) {
        tags.push({
          source: 'PNG text',
          name: decodeBytes(bytes, start, separator, 'latin1'),
          value: decodeBytes(bytes, separator + 1, end, 'latin1'),
        });
      }
    }

    if (type === 'iTXt') {
      const parsed = parseInternationalTextChunk(bytes, start, end);
      if (parsed) tags.push(parsed);
    }

    if (type === 'zTXt') {
      const separator = indexOfByte(bytes, 0, start, end);
      if (separator > start) {
        tags.push({
          source: 'PNG text',
          name: decodeBytes(bytes, start, separator, 'latin1'),
          value: 'Compressed PNG text chunk detected. It will be removed by cleaning.',
        });
      }
    }

    offset = end + 4;
    if (type === 'IEND') break;
  }

  return tags;
}

function parseInternationalTextChunk(bytes, start, end) {
  let cursor = start;
  const keywordEnd = indexOfByte(bytes, 0, cursor, end);
  if (keywordEnd < 0) return null;

  const keyword = decodeBytes(bytes, cursor, keywordEnd, 'latin1');
  cursor = keywordEnd + 1;
  if (cursor + 2 > end) return null;

  const compressionFlag = bytes[cursor];
  cursor += 2;

  const languageEnd = indexOfByte(bytes, 0, cursor, end);
  if (languageEnd < 0) return null;
  cursor = languageEnd + 1;

  const translatedEnd = indexOfByte(bytes, 0, cursor, end);
  if (translatedEnd < 0) return null;
  cursor = translatedEnd + 1;

  return {
    source: 'PNG text',
    name: keyword || 'iTXt',
    value:
      compressionFlag === 0
        ? decodeBytes(bytes, cursor, end, 'utf-8')
        : 'Compressed iTXt chunk detected. It will be removed by cleaning.',
  };
}

function readPngC2paMetadata(bytes) {
  if (!hasBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return [];
  }

  const tags = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) break;

    if (type === 'caBX' || type === 'jUMD') {
      tags.push({
        source: 'C2PA/JUMBF',
        name: 'PNG chunk',
        value: `${type} (${formatBytes(length)})`,
      });
      parseJumbfBoxes(bytes, start, end, tags);
    }

    offset = end + 4;
    if (type === 'IEND') break;
  }

  return tags;
}

function parseJumbfBoxes(bytes, start, end, tags) {
  let offset = start;

  while (offset + 8 <= end) {
    const header = readIsoBoxHeader(bytes, offset, end);
    if (!header) break;

    if (header.type === 'jumb') {
      parseJumbfSuperbox(bytes, header.contentStart, header.end, tags);
    }

    offset = header.end;
  }
}

function parseJumbfSuperbox(bytes, start, end, tags) {
  let offset = start;
  let label = '';
  let typeDescription = '';

  const descriptionHeader = readIsoBoxHeader(bytes, offset, end);
  if (descriptionHeader?.type === 'jumd') {
    const description = parseJumbfDescription(
      bytes,
      descriptionHeader.contentStart,
      descriptionHeader.end,
    );
    label = description.label;
    typeDescription = description.type;

    if (typeDescription) {
      tags.push({
        source: 'C2PA/JUMBF',
        name: 'JUMD type',
        value: label ? `${label}: ${typeDescription}` : typeDescription,
      });
    }

    if (label) {
      tags.push({
        source: 'C2PA/JUMBF',
        name: 'JUMD label',
        value: label,
      });
    }

    if (description.salt) {
      const saltName = c2paSaltName(label);
      if (saltName) {
        tags.push({
          source: 'Jpeg2000',
          name: saltName,
          value: description.salt,
        });
      }
    }

    offset = descriptionHeader.end;
  }

  const source = label ? `C2PA ${label}` : 'C2PA/JUMBF';

  while (offset + 8 <= end) {
    const header = readIsoBoxHeader(bytes, offset, end);
    if (!header) break;

    if (header.type === 'jumb') {
      parseJumbfSuperbox(bytes, header.contentStart, header.end, tags);
    } else {
      parseJumbfLeafBox(bytes, header, source, label, tags);
    }

    offset = header.end;
  }
}

function readIsoBoxHeader(bytes, offset, limit) {
  if (offset + 8 > limit) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let length = view.getUint32(offset, false);
  const type = ascii(bytes, offset + 4, offset + 8);
  let contentStart = offset + 8;

  if (length === 1) {
    if (offset + 16 > limit) return null;
    const high = view.getUint32(offset + 8, false);
    const low = view.getUint32(offset + 12, false);
    length = high * 2 ** 32 + low;
    contentStart = offset + 16;
  } else if (length === 0) {
    length = limit - offset;
  }

  const end = offset + length;
  if (length < contentStart - offset || end > limit) return null;

  return {
    type,
    contentStart,
    end,
  };
}

function parseJumbfDescription(bytes, start, end) {
  if (start + 17 > end) {
    return { label: '', type: '', salt: '' };
  }

  const type = c2paUuidDescription(bytes, start);
  const labelStart = start + 17;
  const labelEnd = indexOfByte(bytes, 0, labelStart, end);
  const rawLabel = decodeBytes(bytes, labelStart, labelEnd >= 0 ? labelEnd : end, 'utf-8');
  const salt = readJumbfSalt(bytes, labelEnd >= 0 ? labelEnd + 1 : end, end);

  return {
    label: rawLabel.replace(/[\u0000-\u001f]+/g, '').trim(),
    type,
    salt,
  };
}

function readJumbfSalt(bytes, start, end) {
  let offset = start;

  while (offset + 8 <= end) {
    const header = readIsoBoxHeader(bytes, offset, end);
    if (!header) break;

    if (header.type === 'c2sh') {
      return bytesToHex(bytes, header.contentStart, header.end);
    }

    offset = header.end;
  }

  return '';
}

function c2paUuidDescription(bytes, start) {
  const fourCc = ascii(bytes, start, start + 4);
  const rest = bytesToHex(bytes, start + 4, start + 16);

  if (/^[\x20-\x7e]{4}$/.test(fourCc) && rest === '00110010800000aa00389b71') {
    return `(${fourCc})-0011-0010-800000aa00389b71`;
  }

  return [
    bytesToHex(bytes, start, start + 4),
    bytesToHex(bytes, start + 4, start + 6),
    bytesToHex(bytes, start + 6, start + 8),
    bytesToHex(bytes, start + 8, start + 10),
    bytesToHex(bytes, start + 10, start + 16),
  ].join('-');
}

function parseJumbfLeafBox(bytes, header, source, label, tags) {
  const { type, contentStart, end } = header;

  if (type === 'c2sh') {
    const saltName = c2paSaltName(label);
    if (saltName) {
      tags.push({
        source: 'Jpeg2000',
        name: saltName,
        value: bytesToHex(bytes, contentStart, end),
      });
    }
    return;
  }

  if (type === 'cbor') {
    parseC2paCborBox(bytes, contentStart, end, source, label, tags);
    return;
  }

  if (type === 'json') {
    const text = decodeBytes(bytes, contentStart, end, 'utf-8');
    tags.push({
      source,
      name: 'JSON payload',
      value: text,
    });
    return;
  }

  if (type === 'bfdb') {
    const mediaType = decodeNullTerminatedText(bytes, contentStart, end);
    if (label === 'c2pa.icon') {
      tags.push({
        source: 'Jpeg2000',
        name: 'C2PA Icon Type',
        value: mediaType || `Binary file box (${formatBytes(end - contentStart)})`,
      });
    }
    tags.push({
      source,
      name: 'Embedded file type',
      value: mediaType || `Binary file box (${formatBytes(end - contentStart)})`,
    });
    return;
  }

  if (type === 'bidb') {
    if (label === 'c2pa.icon') {
      tags.push({
        source: 'Jpeg2000',
        name: 'C2PA Icon Data',
        value: binarySummary(end - contentStart),
      });
    }
    tags.push({
      source,
      name: 'Embedded binary data',
      value: formatBytes(end - contentStart),
    });
  }
}

function parseC2paCborBox(bytes, start, end, source, label, tags) {
  try {
    const decoded = decodeCbor(bytes, start, end);
    addExifToolStyleC2paTags(decoded, label, tags);
    flattenDecodedMetadata(decoded, [], source, tags);
  } catch (error) {
    tags.push({
      source,
      name: 'CBOR payload',
      value: `Detected but not decoded (${formatBytes(end - start)})`,
    });
  }
}

function c2paSaltName(label) {
  const names = {
    'c2pa.icon': 'C2PA Icon Salt',
    'c2pa.actions.v2': 'C2PA Actions V2 Salt',
    'c2pa.certificate-status': 'C2PA Certificate-status Salt',
    'c2pa.hash.data': 'C2PA Hash Data Salt',
  };
  return names[label] || '';
}

function addExifToolStyleC2paTags(decoded, label, tags) {
  if (!decoded || typeof decoded !== 'object') return;

  if (label === 'c2pa.actions.v2' && Array.isArray(decoded.actions)) {
    const actions = decoded.actions;
    pushSummaryTag(tags, 'CBOR', 'Actions Action', actions.map((action) => action.action));
    pushSummaryTag(tags, 'CBOR', 'Actions When', actions.map((action) => exifToolDate(action.when)));
    pushSummaryTag(tags, 'CBOR', 'Actions Software Agent Name', firstValue(actions, 'softwareAgent.name'));
    pushSummaryTag(tags, 'CBOR', 'Actions Software Agent Version', firstValue(actions, 'softwareAgent.version'));
    pushSummaryTag(tags, 'CBOR', 'Actions Digital Source Type', firstValue(actions, 'digitalSourceType'));
    return;
  }

  if (label === 'c2pa.certificate-status') {
    pushSummaryTag(tags, 'CBOR', 'Ocsp Vals', decoded.ocspVals);
    return;
  }

  if (label === 'c2pa.hash.data') {
    const exclusion = Array.isArray(decoded.exclusions) ? decoded.exclusions[0] : null;
    pushSummaryTag(tags, 'CBOR', 'Exclusions Start', exclusion?.start);
    pushSummaryTag(tags, 'CBOR', 'Exclusions Length', exclusion?.length);
    pushSummaryTag(tags, 'CBOR', 'Name', decoded.name);
    pushSummaryTag(tags, 'CBOR', 'Alg', decoded.alg);
    pushSummaryTag(tags, 'CBOR', 'Hash', binarySummary(decoded.hash));
    pushSummaryTag(tags, 'CBOR', 'Pad', binarySummary(decoded.pad));
    return;
  }

  if (label === 'c2pa.claim.v2') {
    const generator = decoded.claim_generator_info || {};
    pushSummaryTag(tags, 'CBOR', 'Instance ID', decoded.instanceID);
    pushSummaryTag(tags, 'CBOR', 'Claim Generator Info Name', generator.name);
    pushSummaryTag(tags, 'CBOR', 'Claim Generator Info Icon Url', generator.icon?.url);
    pushSummaryTag(tags, 'CBOR', 'Claim Generator Info Icon Hash', binarySummary(generator.icon?.hash));
    pushSummaryTag(tags, 'CBOR', 'Claim Generator Info Spec Version', generator.specVersion);
    pushSummaryTag(
      tags,
      'CBOR',
      'Claim Generator Info Org Contentauth C2 Pa Rs',
      generator['org.contentauth.c2pa_rs'] || generator.org?.contentauth?.c2pa_rs,
    );
    pushSummaryTag(tags, 'CBOR', 'Signature', decoded.signature);
    pushSummaryTag(tags, 'CBOR', 'Created Assertions Url', decoded.created_assertions?.map((item) => item.url));
    pushSummaryTag(
      tags,
      'CBOR',
      'Created Assertions Hash',
      decoded.created_assertions?.map((item) => binarySummary(item.hash)),
    );
    pushSummaryTag(tags, 'CBOR', 'Title', decoded['dc:title']);
    return;
  }

  if (label === 'c2pa.signature') {
    const payload = decoded?.['CBOR tag 18'];
    if (!Array.isArray(payload)) return;

    pushSummaryTag(tags, 'CBOR', 'Item 0', binarySummary(payload[0]));
    pushSummaryTag(tags, 'CBOR', 'Item 1 Sig Tst 2 Tst Tokens Val', binarySummary(payload[1]?.sigTst2?.tstTokens?.[0]?.val));
    pushSummaryTag(tags, 'CBOR', 'Item 1R Vals Ocsp Vals', binarySummary(payload[1]?.rVals?.ocspVals));
    pushSummaryTag(tags, 'CBOR', 'Item 1 Pad', binarySummary(payload[1]?.pad));
    pushSummaryTag(tags, 'CBOR', 'Item 2', payload[2] === null ? 'null' : payload[2]);
    pushSummaryTag(tags, 'CBOR', 'Item 3', binarySummary(payload[3]));
  }
}

function pushSummaryTag(tags, source, name, value) {
  if (value == null || value === '') return;
  if (Array.isArray(value) && !value.length) return;

  tags.push({
    source,
    name,
    value,
  });
}

function firstValue(items, path) {
  const keys = path.split('.');
  for (const item of items) {
    let value = item;
    for (const key of keys) {
      value = value?.[key];
    }
    if (value != null && value !== '') return value;
  }
  return '';
}

function exifToolDate(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/^(\d{4})-(\d{2})-(\d{2})T/, '$1:$2:$3 ');
}

function binarySummary(value) {
  if (Array.isArray(value) && value.length === 1) {
    return binarySummary(value[0]);
  }

  const length = ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? value.byteLength : value;
  if (!Number.isFinite(length)) return '';
  return `(Binary data ${length} bytes, use -b option to extract)`;
}

function flattenDecodedMetadata(value, path, source, tags) {
  if (value == null || ArrayBuffer.isView(value) || typeof value !== 'object') {
    tags.push({
      source,
      name: path.length ? path.join('.') : 'Value',
      value,
    });
    return;
  }

  if (Array.isArray(value)) {
    if (!value.length) {
      tags.push({
        source,
        name: path.length ? path.join('.') : 'Value',
        value: '[]',
      });
      return;
    }

    if (value.every((item) => item == null || typeof item !== 'object' || ArrayBuffer.isView(item))) {
      tags.push({
        source,
        name: path.length ? path.join('.') : 'Value',
        value,
      });
      return;
    }

    value.forEach((item, index) => {
      flattenDecodedMetadata(item, [...path.slice(0, -1), `${path.at(-1) || 'item'}[${index}]`], source, tags);
    });
    return;
  }

  const entries = Object.entries(value);
  if (!entries.length) {
    tags.push({
      source,
      name: path.length ? path.join('.') : 'Value',
      value: '{}',
    });
    return;
  }

  for (const [key, nestedValue] of entries) {
    flattenDecodedMetadata(nestedValue, [...path, key], source, tags);
  }
}

function decodeCbor(bytes, start, end) {
  const reader = {
    bytes,
    offset: start,
    end,
  };
  return readCborValue(reader, 0);
}

function readCborValue(reader, depth) {
  if (depth > 64) {
    throw new Error('CBOR nesting is too deep.');
  }

  if (reader.offset >= reader.end) {
    throw new Error('Unexpected end of CBOR data.');
  }

  const initial = reader.bytes[reader.offset++];
  const major = initial >> 5;
  const additional = initial & 0x1f;

  if (initial === 0xff) {
    return CborBreak;
  }

  if (major === 0) return readCborLength(reader, additional);
  if (major === 1) return -1 - readCborLength(reader, additional);

  if (major === 2) {
    if (additional === 31) return readIndefiniteCborBytes(reader);
    return readCborBytes(reader, readCborLength(reader, additional));
  }

  if (major === 3) {
    if (additional === 31) return readIndefiniteText(reader, depth);
    const length = readCborLength(reader, additional);
    return decodeCborText(reader, length);
  }

  if (major === 4) {
    return readCborArray(reader, additional, depth);
  }

  if (major === 5) {
    return readCborMap(reader, additional, depth);
  }

  if (major === 6) {
    const tag = readCborLength(reader, additional);
    const value = readCborValue(reader, depth + 1);
    if ((tag === 0 || tag === 1) && typeof value === 'string') return value;
    return {
      [`CBOR tag ${tag}`]: value,
    };
  }

  if (major === 7) {
    return readCborSimple(reader, additional);
  }

  throw new Error('Unsupported CBOR value.');
}

function readCborLength(reader, additional) {
  if (additional < 24) return additional;
  if (additional === 24) return readCborUint(reader, 1);
  if (additional === 25) return readCborUint(reader, 2);
  if (additional === 26) return readCborUint(reader, 4);
  if (additional === 27) return readCborUint(reader, 8);
  throw new Error('Unsupported indefinite CBOR length.');
}

function readCborUint(reader, length) {
  if (reader.offset + length > reader.end) {
    throw new Error('Unexpected end of CBOR integer.');
  }

  let value = 0;
  for (let index = 0; index < length; index += 1) {
    value = value * 256 + reader.bytes[reader.offset + index];
  }
  reader.offset += length;
  return value;
}

function readCborBytes(reader, length) {
  if (reader.offset + length > reader.end) {
    throw new Error('Unexpected end of CBOR byte string.');
  }

  const value = reader.bytes.slice(reader.offset, reader.offset + length);
  reader.offset += length;
  return value;
}

function readIndefiniteCborBytes(reader) {
  const chunks = [];

  while (reader.offset < reader.end) {
    const chunk = readCborValue(reader, 0);
    if (chunk === CborBreak) break;
    if (!ArrayBuffer.isView(chunk)) throw new Error('Invalid indefinite byte string.');
    chunks.push(chunk);
  }

  return concatenateUint8Arrays(chunks);
}

function decodeCborText(reader, length) {
  if (reader.offset + length > reader.end) {
    throw new Error('Unexpected end of CBOR text string.');
  }

  const value = decodeBytes(reader.bytes, reader.offset, reader.offset + length, 'utf-8');
  reader.offset += length;
  return value;
}

function readIndefiniteText(reader, depth) {
  let value = '';
  while (reader.offset < reader.end) {
    const chunk = readCborValue(reader, depth + 1);
    if (chunk === CborBreak) break;
    value += String(chunk);
  }
  return value;
}

function readCborArray(reader, additional, depth) {
  const values = [];

  if (additional === 31) {
    while (reader.offset < reader.end) {
      const value = readCborValue(reader, depth + 1);
      if (value === CborBreak) break;
      values.push(value);
    }
    return values;
  }

  const length = readCborLength(reader, additional);
  for (let index = 0; index < length; index += 1) {
    values.push(readCborValue(reader, depth + 1));
  }
  return values;
}

function readCborMap(reader, additional, depth) {
  const value = {};

  if (additional === 31) {
    while (reader.offset < reader.end) {
      const key = readCborValue(reader, depth + 1);
      if (key === CborBreak) break;
      value[stringifyCborKey(key)] = readCborValue(reader, depth + 1);
    }
    return value;
  }

  const length = readCborLength(reader, additional);
  for (let index = 0; index < length; index += 1) {
    const key = readCborValue(reader, depth + 1);
    value[stringifyCborKey(key)] = readCborValue(reader, depth + 1);
  }
  return value;
}

function readCborSimple(reader, additional) {
  if (additional === 20) return false;
  if (additional === 21) return true;
  if (additional === 22) return null;
  if (additional === 23) return undefined;
  if (additional === 24) return readCborUint(reader, 1);

  if (additional === 25) {
    return decodeHalfFloat(readCborUint(reader, 2));
  }

  if (additional === 26) {
    const view = new DataView(reader.bytes.buffer, reader.bytes.byteOffset + reader.offset, 4);
    reader.offset += 4;
    return view.getFloat32(0, false);
  }

  if (additional === 27) {
    const view = new DataView(reader.bytes.buffer, reader.bytes.byteOffset + reader.offset, 8);
    reader.offset += 8;
    return view.getFloat64(0, false);
  }

  if (additional === 31) return CborBreak;
  return `simple(${additional})`;
}

function decodeHalfFloat(value) {
  const exponent = (value & 0x7c00) >> 10;
  const fraction = value & 0x03ff;
  const sign = value & 0x8000 ? -1 : 1;

  if (exponent === 0) return sign * 2 ** -14 * (fraction / 2 ** 10);
  if (exponent === 31) return fraction ? Number.NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 2 ** 10);
}

function stringifyCborKey(key) {
  if (typeof key === 'string') return key;
  if (typeof key === 'number' || typeof key === 'boolean') return String(key);
  if (ArrayBuffer.isView(key)) return `bytes:${bytesToHex(key, 0, Math.min(key.byteLength, 16))}`;
  return stringifyValue(key) || 'key';
}

const CborBreak = Symbol('CBOR break');

function concatenateUint8Arrays(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return combined;
}

function decodeNullTerminatedText(bytes, start, end) {
  let cursor = start;
  while (cursor < end && bytes[cursor] === 0) {
    cursor += 1;
  }

  const textEnd = indexOfByte(bytes, 0, cursor, end);
  return decodeBytes(bytes, cursor, textEnd >= 0 ? textEnd : end, 'utf-8');
}

function readJpegStructuralMetadata(bytes) {
  if (!hasBytes(bytes, [0xff, 0xd8])) return [];

  const tags = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;

  while (offset + 4 < bytes.length) {
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;

    if (marker === 0xda || marker === 0xd9) break;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) break;

    const segmentLength = view.getUint16(offset, false);
    const start = offset + 2;
    const end = offset + segmentLength;
    if (segmentLength < 2 || end > bytes.length) break;

    const encoding = jpegEncodingProcess(marker);
    if (encoding) {
      tags.push({
        source: 'File',
        name: 'Encoding Process',
        value: encoding,
      });
      break;
    }

    offset = end;
  }

  return tags;
}

function jpegEncodingProcess(marker) {
  const processes = {
    0xc0: 'Baseline DCT, Huffman coding',
    0xc1: 'Extended sequential DCT, Huffman coding',
    0xc2: 'Progressive DCT, Huffman coding',
    0xc3: 'Lossless, Huffman coding',
    0xc5: 'Differential sequential DCT, Huffman coding',
    0xc6: 'Differential progressive DCT, Huffman coding',
    0xc7: 'Differential lossless, Huffman coding',
    0xc9: 'Extended sequential DCT, arithmetic coding',
    0xca: 'Progressive DCT, arithmetic coding',
    0xcb: 'Lossless, arithmetic coding',
    0xcd: 'Differential sequential DCT, arithmetic coding',
    0xce: 'Differential progressive DCT, arithmetic coding',
    0xcf: 'Differential lossless, arithmetic coding',
  };
  return processes[marker] || '';
}

function readJpegSupplementalMetadata(bytes) {
  if (!hasBytes(bytes, [0xff, 0xd8])) return [];

  const tags = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;

  while (offset + 4 < bytes.length) {
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;

    if (marker === 0xda || marker === 0xd9) break;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) break;

    const segmentLength = view.getUint16(offset, false);
    const start = offset + 2;
    const end = offset + segmentLength;
    if (segmentLength < 2 || end > bytes.length) break;

    if (marker === 0xfe) {
      tags.push({
        source: 'JPEG comment',
        name: 'Comment',
        value: decodeBytes(bytes, start, end, 'latin1'),
      });
    }

    if (marker === 0xe1) {
      const xmpTag = readJpegXmpPacket(bytes, start, end);
      if (xmpTag) tags.push(xmpTag);
    }

    offset = end;
  }

  return tags;
}

function readJpegXmpPacket(bytes, start, end) {
  const header = 'http://ns.adobe.com/xap/1.0/';
  const headerText = decodeBytes(bytes, start, Math.min(end, start + header.length + 8), 'latin1');

  if (headerText.startsWith(header)) {
    const nullByte = indexOfByte(bytes, 0, start, end);
    const packetStart = nullByte >= 0 ? nullByte + 1 : start + header.length;
    return {
      source: 'XMP packet',
      name: 'Raw packet',
      value: decodeBytes(bytes, packetStart, end, 'utf-8'),
    };
  }

  const segmentText = decodeBytes(bytes, start, end, 'utf-8');
  const xmpStart = segmentText.search(/<x:xmpmeta|<rdf:RDF/i);
  if (xmpStart >= 0) {
    return {
      source: 'XMP packet',
      name: 'Raw packet',
      value: segmentText.slice(xmpStart),
    };
  }

  return null;
}

function readWebpSupplementalMetadata(bytes) {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WEBP') {
    return [];
  }

  const tags = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;

  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, offset + 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) break;

    if (type === 'XMP ') {
      tags.push({
        source: 'WebP XMP',
        name: 'Raw packet',
        value: decodeBytes(bytes, start, end, 'utf-8'),
      });
    }

    offset = end + (length % 2);
  }

  return tags;
}

function readGifComments(bytes) {
  const signature = ascii(bytes, 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return [];

  const tags = [];
  for (let index = 13; index + 2 < bytes.length; index += 1) {
    if (bytes[index] !== 0x21 || bytes[index + 1] !== 0xfe) continue;

    const chunks = [];
    let cursor = index + 2;
    while (cursor < bytes.length && bytes[cursor] > 0) {
      const blockLength = bytes[cursor];
      const start = cursor + 1;
      const end = start + blockLength;
      if (end > bytes.length) break;
      chunks.push(bytes.slice(start, end));
      cursor = end;
    }

    if (chunks.length) {
      const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const combined = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }

      tags.push({
        source: 'GIF comment',
        name: 'Comment',
        value: decodeBytes(combined, 0, combined.length, 'latin1'),
      });
    }
  }

  return tags;
}

function mergeTags(tags) {
  const seen = new Set();
  const merged = [];

  for (const tag of tags) {
    const normalized = {
      source: tag.source || 'Metadata',
      name: tag.name || 'Tag',
      value: stringifyValue(tag.value),
      rawValue: stringifyValue(tag.rawValue ?? tag.value),
    };
    const key = `${normalized.source}\u0000${normalized.name}\u0000${normalized.value}`;
    if (seen.has(key) || !normalized.value) continue;
    seen.add(key);
    merged.push(normalized);
  }

  return merged.sort((a, b) => {
    const bySource = a.source.localeCompare(b.source);
    return bySource || a.name.localeCompare(b.name);
  });
}

function isUsefulMetadataTag(tag) {
  const source = tag.source.toLowerCase();
  const name = tag.name.toLowerCase().replace(/[\s_-]/g, '');

  if (source === 'file') return false;

  if (
    source.includes('png') &&
    [
      'bitdepth',
      'colortype',
      'compression',
      'filter',
      'imageheight',
      'imagewidth',
      'interlace',
    ].includes(name)
  ) {
    return false;
  }

  if (
    source.includes('jfif') &&
    [
      'jfifthumbnailheight',
      'jfifthumbnailwidth',
      'jfifversion',
      'resolutionunit',
      'xresolution',
      'yresolution',
    ].includes(name)
  ) {
    return false;
  }

  return true;
}

function isTechnicalMetadataTag(tag) {
  const source = tag.source.toLowerCase();
  const name = tag.name.toLowerCase().replace(/[\s_-]/g, '');

  if (source === 'file') {
    return [
      'bitspersample',
      'colorcomponents',
      'encodingprocess',
      'filetype',
      'imageheight',
      'imagewidth',
      'subsampling',
    ].includes(name);
  }

  if (source.includes('jfif')) {
    return [
      'jfifthumbnailheight',
      'jfifthumbnailwidth',
      'jfifversion',
      'resolutionunit',
      'xresolution',
      'yresolution',
    ].includes(name);
  }

  if (source.includes('png')) {
    return [
      'bitdepth',
      'colortype',
      'compression',
      'filter',
      'imageheight',
      'imagewidth',
      'interlace',
    ].includes(name);
  }

  return false;
}

function sourceFromPath(path) {
  const sourceKey = String(path[0] || 'metadata').toLowerCase();
  const sourceMap = {
    exif: 'EXIF',
    gps: 'GPS',
    icc: 'ICC',
    iptc: 'IPTC',
    jfif: 'JFIF',
    mpf: 'MPF',
    photoshop: 'Photoshop',
    png: 'PNG',
    pngfile: 'PNG',
    xmp: 'XMP',
  };
  return sourceMap[sourceKey] || titleCase(path.length > 1 ? path[0] : 'Metadata');
}

function stringifyValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 4000) {
      return `${trimmed.slice(0, 4000)} ... (${trimmed.length} characters)`;
    }
    return trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof ArrayBuffer) return `[binary data, ${formatBytes(value.byteLength)}]`;
  if (ArrayBuffer.isView(value)) return `[binary data, ${formatBytes(value.byteLength)}]`;

  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'number') && value.length > 32) {
      return `${value.slice(0, 24).join(', ')} ... (${value.length} values)`;
    }
    return value.map(stringifyValue).filter(Boolean).join(', ');
  }

  try {
    return JSON.stringify(value, (_key, nestedValue) => {
      if (nestedValue instanceof ArrayBuffer || ArrayBuffer.isView(nestedValue)) {
        return `[binary data, ${formatBytes(nestedValue.byteLength)}]`;
      }
      return nestedValue;
    });
  } catch {
    return String(value);
  }
}

function normalizeReaderMessage(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  if (!message || /no .*metadata|no .*exif|no .*iptc|no .*xmp/i.test(message)) {
    return '';
  }
  return message;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(value >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatDelta(bytes) {
  if (bytes === 0) return 'no size change';
  const sign = bytes > 0 ? '+' : '-';
  return `${sign}${formatBytes(Math.abs(bytes))}`;
}

function titleCase(value) {
  return String(value)
    .replace(/[_-]/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function hasBytes(bytes, expected) {
  return expected.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes, start, end) {
  if (start < 0 || end > bytes.length || start >= end) return '';
  let value = '';
  for (let index = start; index < end; index += 1) {
    value += String.fromCharCode(bytes[index]);
  }
  return value;
}

function decodeBytes(bytes, start, end, encoding) {
  try {
    return new TextDecoder(encoding).decode(bytes.slice(start, end)).replace(/\0/g, '').trim();
  } catch {
    return ascii(bytes, start, end).replace(/\0/g, '').trim();
  }
}

function bytesToHex(bytes, start, end) {
  let value = '';
  for (let index = start; index < end; index += 1) {
    value += bytes[index].toString(16).padStart(2, '0');
  }
  return value;
}

function indexOfByte(bytes, byte, start, end) {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] === byte) return index;
  }
  return -1;
}

export { readMetadata, formatBytes, formatDelta };
