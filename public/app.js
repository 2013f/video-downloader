(() => {
  'use strict';

  const form = document.getElementById('url-form');
  const input = document.getElementById('url-input');
  const pasteButton = document.getElementById('paste-btn');
  const fetchButton = document.getElementById('fetch-btn');
  const results = document.getElementById('results');
  const errorBanner = document.getElementById('error-banner');
  const errorMessage = document.getElementById('error-message');
  const thumb = document.getElementById('video-thumb');
  const thumbPlaceholder = document.getElementById('thumb-placeholder');
  const title = document.getElementById('video-title');
  const uploader = document.getElementById('video-uploader');
  const duration = document.getElementById('video-duration');
  const grid = document.getElementById('format-grid');
  const count = document.getElementById('format-count');
  const hint = document.getElementById('format-hint');
  const downloadButton = document.getElementById('dl-btn');
  const status = document.getElementById('dl-status');
  const themeToggle = document.getElementById('theme-toggle');
  const savedTheme = localStorage.getItem('rida-theme');
  if (savedTheme === 'dark') document.documentElement.dataset.theme = 'dark';
  const updateThemeButton = () => {
    const dark = document.documentElement.dataset.theme === 'dark';
    themeToggle.setAttribute('aria-label', `Switch to ${dark ? 'light' : 'dark'} mode`);
    themeToggle.innerHTML = `<span aria-hidden="true">${dark ? '☀' : '☾'}</span>`;
  };
  updateThemeButton();
  themeToggle.addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('rida-theme', dark ? 'dark' : 'light');
    updateThemeButton();
  });
  let currentUrl = '';
  let selectedFormat = '';
  let selectedExt = 'mp4';
  let requestController;

  const showError = (message) => {
    errorMessage.textContent = message;
    errorBanner.hidden = false;
    results.hidden = true;
  };
  const clearError = () => { errorBanner.hidden = true; };
  const secondsToTime = (value) => {
    if (!Number.isFinite(value) || value <= 0) return '';
    const seconds = Math.floor(value);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainder = seconds % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}` : `${minutes}:${String(remainder).padStart(2, '0')}`;
  };
  const humanSize = (value) => {
    if (!Number.isFinite(value) || value <= 0) return 'Size varies';
    const units = ['B', 'KB', 'MB', 'GB'];
    let size = value;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
    return `${size.toFixed(1)} ${units[unit]}`;
  };
  const formatOptions = (formats) => {
    const video = new Map();
    let audio = null;
    for (const item of formats) {
      if (!item || !/^[\w.-]+$/.test(String(item.format_id)) || !/^[a-z0-9]{2,5}$/i.test(String(item.ext))) continue;
      if (item.vcodec && item.vcodec !== 'none') {
        const key = item.resolution || (item.height ? `${item.height}p` : 'Video');
        const prior = video.get(key);
        if (!prior || (item.height || 0) > (prior.height || 0) || ((item.height || 0) === (prior.height || 0) && (item.tbr || 0) > (prior.tbr || 0))) video.set(key, item);
      } else if (item.acodec && item.acodec !== 'none' && (!audio || (item.tbr || 0) > (audio.tbr || 0))) audio = item;
    }
    const sorted = [...video.entries()].sort((a, b) => (parseInt(b[0], 10) || 0) - (parseInt(a[0], 10) || 0));
    const options = [];
    if (sorted.length && audio) {
      for (const [resolution, item] of sorted) {
        options.push({ id: `${item.format_id}+${audio.format_id}`, ext: 'mp4', label: `${resolution} · MP4`, resolution: 'VIDEO + SOUND', note: `Merged MP4 · ${humanSize(item.filesize)}` });
      }
    }
    for (const [resolution, item] of sorted) {
      if (item.acodec && item.acodec !== 'none') options.push({ id: item.format_id, ext: item.ext, label: `${resolution} · audio included`, resolution: `${item.ext.toUpperCase()} · VIDEO + SOUND`, note: `Single file · ${humanSize(item.filesize)}` });
    }
    if (audio) options.push({ id: audio.format_id, ext: audio.ext, label: 'Audio only', resolution: audio.ext.toUpperCase(), note: humanSize(audio.filesize) });
    if (audio) options.push({ id: 'audio-mp3', ext: 'mp3', label: 'MP3 audio', resolution: 'MP3', note: 'Converted audio · smaller file' });
    return options;
  };
  const renderFormats = (formats) => {
    grid.replaceChildren();
    const options = formatOptions(formats);
    count.textContent = options.length ? `${options.length} options` : '';
    if (!options.length) {
      hint.textContent = 'No downloadable formats were found for this video.';
      selectedFormat = '';
      downloadButton.disabled = true;
      return;
    }
    selectedFormat = options[0].id;
    selectedExt = options[0].ext;
    options.forEach((option, index) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `format-card${index === 0 ? ' selected' : ''}`;
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', index === 0 ? 'true' : 'false');
      card.dataset.format = option.id;
      const top = document.createElement('span'); top.className = 'format-top';
      const label = document.createElement('span'); label.className = 'format-label'; label.textContent = option.label;
      const check = document.createElement('span'); check.className = 'format-check'; check.setAttribute('aria-hidden', 'true'); check.textContent = '✓';
      top.append(label, check);
      const resolution = document.createElement('span'); resolution.className = 'format-resolution'; resolution.textContent = option.resolution;
      const note = document.createElement('span'); note.className = 'format-note'; note.textContent = option.note;
      card.append(top, resolution, note);
      card.addEventListener('click', () => {
        grid.querySelectorAll('.format-card').forEach((el) => { el.classList.remove('selected'); el.setAttribute('aria-checked', 'false'); });
        card.classList.add('selected'); card.setAttribute('aria-checked', 'true');
        selectedFormat = option.id;
        selectedExt = option.ext;
        downloadButton.disabled = false;
        status.textContent = `Selected ${option.label}. The file streams directly to your browser.`;
      });
      grid.append(card);
    });
    downloadButton.disabled = false;
    hint.textContent = 'MP4 quality options include video and sound. Higher resolutions can take longer to prepare.';
    status.textContent = `Selected ${options[0].label}. The file streams directly to your browser.`;
  };

  pasteButton.addEventListener('click', async () => {
    try {
      const value = await navigator.clipboard.readText();
      if (value.trim()) { input.value = value.trim(); input.focus(); clearError(); }
    } catch {
      showError('Clipboard access is unavailable. Paste the link into the field instead.');
    }
  });
  input.addEventListener('input', clearError);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearError();
    const url = input.value.trim();
    let parsed;
    try { parsed = new URL(url); } catch { showError('Enter a valid public video link.'); return; }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      showError('Use a public HTTP or HTTPS video link without login details.'); return;
    }
    requestController?.abort();
    requestController = new AbortController();
    const timeout = setTimeout(() => requestController.abort(), 120000);
    fetchButton.disabled = true;
    fetchButton.textContent = 'Looking up…';
    results.hidden = true;
    try {
      const response = await fetch(`/api/info?url=${encodeURIComponent(url)}`, { headers: { Accept: 'application/json' }, signal: requestController.signal });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Could not find that video.');
      currentUrl = url;
      title.textContent = data.title || 'Untitled video';
      uploader.textContent = data.uploader ? `By ${data.uploader}` : '';
      duration.textContent = secondsToTime(data.duration);
      thumb.onerror = () => { thumb.hidden = true; thumbPlaceholder.hidden = false; };
      try {
        const imageUrl = data.thumbnail ? new URL(data.thumbnail) : null;
        if (imageUrl && ['http:', 'https:'].includes(imageUrl.protocol)) { thumb.src = imageUrl.href; thumb.hidden = false; thumbPlaceholder.hidden = true; }
        else { thumb.removeAttribute('src'); thumb.hidden = true; thumbPlaceholder.hidden = false; }
      } catch { thumb.removeAttribute('src'); thumb.hidden = true; thumbPlaceholder.hidden = false; }
      renderFormats(Array.isArray(data.formats) ? data.formats : []);
      results.hidden = false;
      results.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      showError(error.name === 'AbortError' ? 'The lookup took too long. Try again in a moment.' : (error.message || 'Unable to look up this video.'));
    } finally {
      clearTimeout(timeout);
      fetchButton.disabled = false;
      fetchButton.textContent = 'Find video';
    }
  });
  downloadButton.addEventListener('click', () => {
    if (!currentUrl || !selectedFormat) return;
    const href = `/api/download?url=${encodeURIComponent(currentUrl)}&format=${encodeURIComponent(selectedFormat)}&ext=${encodeURIComponent(selectedExt)}`;
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    status.textContent = 'Download requested. Your browser will save the file when it is ready.';
  });
  document.getElementById('reset-btn').addEventListener('click', () => {
    requestController?.abort();
    currentUrl = ''; selectedFormat = ''; selectedExt = 'mp4';
    form.reset(); results.hidden = true; clearError();
    input.focus();
  });
})();
