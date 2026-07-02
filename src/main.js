import { readMetadata, formatBytes, formatDelta } from './metadata.js';
import { stripImageMetadataBytes } from './strip.js';
import JSZip from 'jszip';
import './styles.css';

const state = {
  items: new Map(),
  nextId: 1,
  search: '',
  batchBusy: false,
};

const elements = {
  dropZone: document.querySelector('#dropZone'),
  fileInput: document.querySelector('#fileInput'),
  metadataSearch: document.querySelector('#metadataSearch'),
  cleanAllButton: document.querySelector('#cleanAllButton'),
  emptyState: document.querySelector('#emptyState'),
  imageList: document.querySelector('#imageList'),
};

const SUPPORTED_SAME_FORMATS = new Map([
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/png', 'image/png'],
  ['image/webp', 'image/webp'],
]);

const AI_HINTS = [
  'ai',
  'a1111',
  'automatic1111',
  'cfg',
  'c2pa',
  'comfy',
  'comfyui',
  'contentauth',
  'creator tool',
  'diffusion',
  'digital source type',
  'generated',
  'generation',
  'gpt-image',
  'invokeai',
  'midjourney',
  'model',
  'negative prompt',
  'openai',
  'parameters',
  'prompt',
  'sampler',
  'seed',
  'software',
  'stable diffusion',
  'steps',
  'trainedalgorithmicmedia',
  'workflow',
];

bindEvents();
render();

function bindEvents() {
  elements.dropZone.addEventListener('click', () => elements.fileInput.click());
  elements.dropZone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      elements.fileInput.click();
    }
  });

  elements.fileInput.addEventListener('change', (event) => {
    addFiles(event.target.files);
    event.target.value = '';
  });

  ['dragenter', 'dragover'].forEach((eventName) => {
    elements.dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      elements.dropZone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    elements.dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      elements.dropZone.classList.remove('is-dragover');
    });
  });

  elements.dropZone.addEventListener('drop', (event) => {
    addFiles(event.dataTransfer.files);
  });

  elements.metadataSearch.addEventListener('input', (event) => {
    state.search = event.target.value.trim().toLowerCase();
    render();
  });

  elements.cleanAllButton.addEventListener('click', downloadBatch);

  elements.imageList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;

    const item = state.items.get(button.dataset.id);
    if (!item) return;

    if (button.dataset.action === 'download-default') {
      cleanAndDownloadImage(item.id);
    }

    if (button.dataset.action === 'remove') removeImage(item.id);
  });
}

function addFiles(fileList) {
  const files = Array.from(fileList).filter(isLikelyImage);
  if (!files.length) return;

  for (const file of files) {
    const id = String(state.nextId++);
    const item = {
      id,
      file,
      objectUrl: URL.createObjectURL(file),
      status: 'loading',
      metadata: { tags: [], technicalTags: [], readerMessage: '' },
      cleaned: null,
      cleanStatus: 'idle',
      error: '',
    };

    state.items.set(id, item);
    inspectImage(id);
  }

  render();
}

async function inspectImage(id) {
  const item = state.items.get(id);
  if (!item) return;

  try {
    const [dimensions, metadata] = await Promise.all([
      loadImageDimensions(item.objectUrl),
      readMetadata(item.file),
    ]);
    const technicalTags = [
      ...readLocalFileTechnicalTags(item.file),
      ...(metadata.technicalTags || []),
    ];

    Object.assign(item, {
      width: dimensions.width,
      height: dimensions.height,
      metadata: {
        ...metadata,
        technicalTags,
      },
      status: 'ready',
    });
  } catch (error) {
    item.status = 'error';
    item.error = error instanceof Error ? error.message : 'Could not inspect this image.';
  }

  render();
}

async function cleanAndDownloadImage(id) {
  const cleaned = await cleanImage(id);
  if (cleaned) downloadBlob(cleaned.blob, cleaned.name);
}

async function downloadBatch() {
  if (state.batchBusy) return;

  const items = Array.from(state.items.values()).filter(canClean);
  if (!items.length) return;

  state.batchBusy = true;
  render();

  const cleanedItems = [];
  for (const item of items) {
    const cleaned = await cleanImage(item.id);
    if (cleaned) cleanedItems.push(cleaned);
  }

  if (cleanedItems.length === 1) {
    downloadBlob(cleanedItems[0].blob, cleanedItems[0].name);
  } else if (cleanedItems.length > 1) {
    await downloadCleanedZip(cleanedItems);
  }

  state.batchBusy = false;
  render();
}

async function cleanImage(id) {
  const item = state.items.get(id);
  if (!canClean(item)) return;

  item.cleanStatus = 'cleaning';
  item.cleanError = '';
  revokeCleanedUrl(item);
  item.cleaned = null;
  render();

  try {
    const cleaned = await createCleanedImage(item);
    const afterMetadata = await readMetadata(cleaned.blob);

    item.cleaned = {
      ...cleaned,
      metadata: afterMetadata,
    };
    item.cleanStatus = 'done';
    render();
    return item.cleaned;
  } catch (error) {
    item.cleanStatus = 'error';
    item.cleanError = error instanceof Error ? error.message : 'Could not clean this image.';
  }

  render();
  return null;
}

async function createCleanedImage(item) {
  const bytePreserved = await stripOriginalMetadata(item.file);
  if (bytePreserved) return bytePreserved;

  return reencodeImage(item);
}

async function stripOriginalMetadata(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const stripped = stripImageMetadataBytes(bytes, file.type);
  if (!stripped) return null;

  const blob = new Blob([stripped.bytes], { type: stripped.type });
  return {
    blob,
    url: URL.createObjectURL(blob),
    name: cleanedFileName(file.name, blob.type || stripped.type),
    type: blob.type || stripped.type,
    requestedType: blob.type || stripped.type,
    size: blob.size,
    preservedEncoding: stripped.preservedEncoding,
  };
}

async function reencodeImage(item) {
  const image = await loadImageElement(item.objectUrl);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;

  const context = canvas.getContext('2d', { alpha: true });
  if (!context) {
    throw new Error('Canvas is not available in this browser.');
  }

  const requestedMime = chooseFallbackOutputMime(item.file);
  if (requestedMime === 'image/jpeg') {
    context.save();
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.restore();
  }

  context.drawImage(image, 0, 0);

  const encodedBlob = await canvasToBlob(canvas, requestedMime);
  const blob = await stripEncodedMetadata(encodedBlob, requestedMime);
  const actualType = blob.type || requestedMime;
  const name = cleanedFileName(item.file.name, actualType);

  return {
    blob,
    url: URL.createObjectURL(blob),
    name,
    type: actualType,
    requestedType: requestedMime,
    size: blob.size,
    preservedEncoding: false,
  };
}

function render() {
  const items = Array.from(state.items.values()).reverse();
  const cleanableItems = items.filter(canClean);
  const isBusy = Boolean(state.batchBusy);
  const batchSuffix = cleanableItems.length > 1 ? ' ZIP' : '';

  elements.emptyState.hidden = items.length > 0;
  elements.cleanAllButton.disabled = !cleanableItems.length || isBusy;
  elements.cleanAllButton.textContent =
    state.batchBusy ? 'Preparing...' : `Download cleaned${batchSuffix}`;

  elements.imageList.innerHTML = items.map(renderImageCard).join('');
}

function renderImageCard(item) {
  const metadataCount = item.metadata.tags.length;
  const aiCount = item.metadata.tags.filter(isLikelyAiMetadata).length;
  const statusClass = item.status === 'error' ? 'is-error' : '';

  return `
    <article class="image-card ${statusClass}" data-id="${escapeHtml(item.id)}">
      <div class="image-card__media">
        <img src="${escapeAttribute(item.objectUrl)}" alt="" loading="lazy" />
      </div>

      <div class="image-card__body">
        <div class="image-card__header">
          <div>
            <h2>${escapeHtml(item.file.name)}</h2>
            ${renderStatus(item)}
          </div>
          <button class="icon-button" data-action="remove" data-id="${escapeHtml(item.id)}" aria-label="Remove ${escapeAttribute(item.file.name)}">&times;</button>
        </div>

        <dl class="file-facts">
          <div><dt>Type</dt><dd>${escapeHtml(item.file.type || 'Unknown')}</dd></div>
          <div><dt>Dimensions</dt><dd>${item.width ? `${item.width} x ${item.height}` : 'Reading...'}</dd></div>
          <div><dt>Size</dt><dd>${formatBytes(item.file.size)}</dd></div>
          <div><dt>Metadata</dt><dd>${item.status === 'ready' ? `${metadataCount} tag${metadataCount === 1 ? '' : 's'}` : 'Reading...'}</dd></div>
        </dl>

        ${item.status === 'error' ? renderError(item.error) : ''}

        ${item.status === 'ready' ? `
          <div class="metadata-summary ${metadataCount ? 'has-metadata' : 'is-clean'}">
            <strong>${metadataCount ? 'Readable metadata found' : 'No readable metadata found'}</strong>
            <span>${metadataCount ? `${metadataCount} tag${metadataCount === 1 ? '' : 's'} before cleaning` : 'This file has no metadata readable by the browser parser.'}</span>
            ${aiCount ? `<span class="pill">${aiCount} AI-related match${aiCount === 1 ? '' : 'es'}</span>` : ''}
          </div>
          ${item.metadata.readerMessage ? `<p class="reader-message">${escapeHtml(item.metadata.readerMessage)}</p>` : ''}
          ${renderMetadataTable(item.metadata.tags, 'before')}
          ${renderTechnicalDetails(item.metadata.technicalTags)}

          <div class="card-actions">
            <button class="button button--primary" data-action="download-default" data-id="${escapeHtml(item.id)}" ${item.cleanStatus === 'cleaning' ? 'disabled' : ''}>
              ${item.cleanStatus === 'cleaning' ? 'Preparing...' : 'Download cleaned'}
            </button>
          </div>

          ${renderCleanedResult(item)}
        ` : ''}
      </div>
    </article>
  `;
}

function renderStatus(item) {
  if (item.status === 'loading') {
    return '<p class="status-text">Inspecting image and metadata...</p>';
  }

  if (item.status === 'error') {
    return '<p class="status-text status-text--error">Could not read this image</p>';
  }

  return '<p class="status-text">Ready</p>';
}

function renderError(message) {
  return `
    <div class="error-state">
      <strong>Image could not be processed</strong>
      <span>${escapeHtml(message)}</span>
    </div>
  `;
}

function renderMetadataTable(tags, label) {
  if (!tags.length) {
    return `
      <div class="no-metadata">
        <strong>No metadata table to show</strong>
        <span>The parser did not find EXIF, XMP, IPTC, comments, C2PA, or PNG text tags.</span>
      </div>
    `;
  }

  const filteredTags = tags.filter(matchesSearch);
  if (!filteredTags.length) {
    return `
      <div class="no-metadata">
        <strong>No matches</strong>
        <span>Try a different metadata search.</span>
      </div>
    `;
  }

  return `
    <div class="table-wrap" role="region" aria-label="${label} metadata">
      <table>
        <thead>
          <tr>
            <th>Source</th>
            <th>Tag</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          ${filteredTags.map(renderMetadataRow).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderMetadataRow(tag) {
  const aiClass = isLikelyAiMetadata(tag) ? ' class="is-ai-match"' : '';
  return `
    <tr${aiClass}>
      <td>${escapeHtml(tag.source)}</td>
      <td>${escapeHtml(tag.name)}</td>
      <td><span class="metadata-value">${escapeHtml(tag.value)}</span></td>
    </tr>
  `;
}

function renderTechnicalDetails(tags) {
  if (!tags?.length) return '';

  return `
    <details class="technical-details">
      <summary>Technical details (${tags.length})</summary>
      <p>File-system and image-structure fields shown by tools like ExifTool. They are not embedded EXIF/XMP/IPTC/comment metadata.</p>
      ${renderMetadataTable(tags, 'technical details')}
    </details>
  `;
}

function renderCleanedResult(item) {
  if (item.cleanStatus === 'error') {
    return renderError(item.cleanError);
  }

  if (item.cleanStatus === 'cleaning') {
    return `
      <div class="clean-result">
        <strong>Preparing cleaned download...</strong>
        <span>The cleaned image is being re-read for metadata before download.</span>
      </div>
    `;
  }

  if (!item.cleaned) return '';

  const afterCount = item.cleaned.metadata.tags.length;
  const sizeDelta = item.cleaned.size - item.file.size;
  const typeChanged = item.cleaned.type !== item.file.type && item.file.type;
  const typeFallback = item.cleaned.type !== item.cleaned.requestedType;
  const outputLabel = item.cleaned.preservedEncoding
    ? 'Original encoding preserved'
    : 'Canvas fallback output';

  return `
    <div class="clean-result ${afterCount ? 'has-metadata' : 'is-clean'}">
      <div>
        <strong>${afterCount ? 'After check found readable metadata' : 'After check found no readable metadata'}</strong>
        <span>${outputLabel}: ${escapeHtml(item.cleaned.name)} - ${escapeHtml(item.cleaned.type)} - ${formatBytes(item.cleaned.size)} (${formatDelta(sizeDelta)})</span>
      </div>
      ${typeChanged ? `<p>Output type changed from ${escapeHtml(item.file.type)} to ${escapeHtml(item.cleaned.type)}.</p>` : ''}
      ${typeFallback ? `<p>The browser saved ${escapeHtml(item.cleaned.type)} instead of the requested ${escapeHtml(item.cleaned.requestedType)}.</p>` : ''}
      ${item.cleaned.preservedEncoding ? '' : '<p>The browser had to re-encode this format, so file size and compression may change.</p>'}
      ${afterCount ? `
        <details>
          <summary>Show after-clean metadata</summary>
          ${renderMetadataTable(item.cleaned.metadata.tags, 'after')}
        </details>
      ` : ''}
    </div>
  `;
}

function matchesSearch(tag) {
  if (!state.search) return true;
  const haystack = `${tag.source} ${tag.name} ${tag.value}`.toLowerCase();
  return haystack.includes(state.search);
}

function isLikelyAiMetadata(tag) {
  const haystack = `${tag.source} ${tag.name} ${tag.value}`.toLowerCase();
  return AI_HINTS.some((hint) => haystack.includes(hint));
}

function canClean(item) {
  return item && item.status === 'ready' && item.cleanStatus !== 'cleaning';
}

function chooseFallbackOutputMime(file) {
  return SUPPORTED_SAME_FORMATS.get(file.type.toLowerCase()) || 'image/png';
}

function canvasToBlob(canvas, mimeType) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('The browser could not encode this image format.'));
        }
      },
      mimeType,
    );
  });
}

async function stripEncodedMetadata(blob, requestedMime) {
  const mimeType = blob.type || requestedMime;
  if (mimeType !== 'image/png') return blob;

  const buffer = await blob.arrayBuffer();
  const stripped = stripImageMetadataBytes(new Uint8Array(buffer), mimeType);
  return new Blob([stripped?.bytes || buffer], { type: 'image/png' });
}

function loadImageDimensions(url) {
  return loadImageElement(url).then((image) => ({
    width: image.naturalWidth,
    height: image.naturalHeight,
  }));
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('The browser could not decode this image.'));
    image.src = url;
  });
}

function readLocalFileTechnicalTags(file) {
  if (!file.lastModified) return [];

  return [
    {
      source: 'Local file',
      name: 'File Modification Date/Time',
      value: formatExifToolDate(new Date(file.lastModified)),
    },
  ];
}

function formatExifToolDate(date) {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);

  return `${date.getFullYear()}:${padDatePart(date.getMonth() + 1)}:${padDatePart(date.getDate())} ${padDatePart(date.getHours())}:${padDatePart(date.getMinutes())}:${padDatePart(date.getSeconds())}${sign}${padDatePart(Math.floor(absoluteOffset / 60))}:${padDatePart(absoluteOffset % 60)}`;
}

function padDatePart(value) {
  return String(value).padStart(2, '0');
}

async function downloadCleanedZip(cleanedItems) {
  const zip = new JSZip();
  for (const item of cleanedItems) {
    zip.file(item.name, item.blob);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  downloadBlob(blob, 'cleaned-images.zip');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 500);
}

function removeImage(id) {
  const item = state.items.get(id);
  if (!item) return;

  URL.revokeObjectURL(item.objectUrl);
  revokeCleanedUrl(item);
  state.items.delete(id);
  render();
}

function revokeCleanedUrl(item) {
  if (item.cleaned?.url) {
    URL.revokeObjectURL(item.cleaned.url);
  }
}

function isLikelyImage(file) {
  return file.type.startsWith('image/') || /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(file.name);
}

function cleanedFileName(filename, mimeType) {
  const extension = extensionForMime(mimeType);
  const base = filename.replace(/\.[^.]+$/, '') || 'image';
  return `${base}-clean.${extension}`;
}

function extensionForMime(mimeType) {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  return 'png';
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function escapeAttribute(value) {
  return escapeHtml(value);
}
