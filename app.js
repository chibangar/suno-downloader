import { gcm, ctr } from './vendor/ciphers-aes.js';
import { sha256 } from './vendor/hashes-sha256.js';

// ============ Helpers ============
const $ = (sel) => document.querySelector(sel);
const SERVER_MODE =
  /^(localhost|127\.0\.0\.1)$/.test(location.hostname) &&
  new URLSearchParams(location.search).get('static') !== '1';

const CLIP_RE = /suno\.com\/song\/([0-9a-f-]{36})/i;
const RIGHTS_URL = 'https://studio-api-prod.suno.com/api/mango/rights';
const CF_FALLBACK = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/';

// Relay (Deno Deploy) para o modo estático: guarda em localStorage / ?relay=
function getRelay() {
  try {
    const q = new URLSearchParams(location.search).get('relay');
    if (q) localStorage.setItem('suno-relay', q);
    return (localStorage.getItem('suno-relay') || '').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function slugify(s) {
  return (
    String(s || 'suno').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'suno'
  );
}

function fmtTime(sec) {
  if (!isFinite(sec)) return '–:––';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

// ============ WAV encoding ============
function audioBufferToWav(buffer) {
  const numCh = buffer.numberOfChannels;
  const sr = buffer.sampleRate;
  const len = buffer.length;
  const bytesPerSample = 2;
  const dataSize = len * numCh * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, numCh, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * numCh * bytesPerSample, true);
  v.setUint16(32, numCh * bytesPerSample, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataSize, true);
  const channels = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ============ Main downloader ============
const urlInput = $('#urlInput');
const downloadBtn = $('#downloadBtn');
const downloadBtnLabel = $('#downloadBtnLabel');
const progressBar = $('#progressBar');
const resultCard = $('#resultCard');
const resultCover = $('#resultCover');
const resultTitle = $('#resultTitle');
const resultSub = $('#resultSub');
const resultStatus = $('#resultStatus');
const wavBtn = $('#wavBtn');
const origBtn = $('#origBtn');
const previewBtn = $('#previewBtn');
const previewLabel = $('#previewLabel');

let current = null; // { title, cover, audioUrl, contentType, clipId, decrypted? }
let previewAudio = null;

function setStatus(msg, cls) {
  resultStatus.textContent = msg || '';
  resultStatus.className = 'result-status' + (cls ? ' ' + cls : '');
}

// ---------- static-mode: fetch Suno page HTML via CORS proxies ----------
async function fetchSunoHtml(url) {
  const proxies = [
    (u) => 'https://proxy.corsfix.com/?' + encodeURIComponent(u),
    (u) => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u),
  ];
  for (const p of proxies) {
    try {
      const r = await fetch(p(url), { signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const t = await r.text();
      if (t.length > 1000) return t;
    } catch { /* try next proxy */ }
  }
  throw new Error('Não foi possível buscar a página do Suno.');
}

function metaContent(html, prop) {
  const m = html.match(new RegExp(`<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`));
  return m ? m[1] : null;
}

function extractAudioUrl(html) {
  const flat = html.replace(/\\"/g, '"');
  const mb = flat.match(/"media_urls":\[(.*?)\]/);
  if (mb) {
    const um = mb[1].match(/"url":"(https:\/\/[^"]+?\.(?:m4a|mp3|wav|ogg))"/);
    if (um) return um[1];
  }
  const au = flat.match(/"audio_url":"(https:\/\/[^"]+?)"/);
  if (au && !/forbidden/i.test(au[1]) && /\.(m4a|mp3|wav|ogg)(\?|$)/i.test(au[1])) return au[1];
  return null;
}

// ---------- static-mode: resolve (song link or share link) ----------
async function staticResolve(input) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input); } catch { throw new Error('Link inválido.'); }
  if (!/(^|\.)suno\.com$/i.test(url.hostname)) throw new Error('Cole um link do Suno: suno.com/song/... ou suno.com/s/...');

  const relay = getRelay();
  let clipId = (url.href.match(CLIP_RE) || [])[1] || null;
  let title = null, cover = null, audioUrl = null;

  // share link: resolve clipId via relay (prefer) or HTML proxy
  if (!clipId) {
    if (relay) {
      try {
        const r = await fetch(relay + '/resolve/' + encodeURIComponent(url.href), { signal: AbortSignal.timeout(25000) });
        if (r.ok) clipId = (await r.json()).clipId;
      } catch { /* fallback */ }
    }
    if (!clipId) {
      const html = await fetchSunoHtml(url.href);
      const m = html.match(CLIP_RE) || html.match(/"id":"([0-9a-f-]{36})"/);
      if (!m) throw new Error('Não foi achar a música neste link de partilha.');
      clipId = m[1];
    }
  }

  // metadata via relay /clip
  if (relay) {
    try {
      const r = await fetch(relay + '/clip/' + clipId, { signal: AbortSignal.timeout(20000) });
      if (r.ok) {
        const j = await r.json();
        title = j.display_name || j.title || null;
        cover = j.image_url || null;
        const mu = (j.media_urls || [])[0];
        if (mu && mu.url) audioUrl = mu.url;
      }
    } catch { /* fallback */ }
  }

  // fallback: HTML da página para metadados em falta
  if (!title || !audioUrl) {
    try {
      const html = await fetchSunoHtml('https://suno.com/song/' + clipId);
      if (!title) title = metaContent(html, 'og:title');
      if (!cover) cover = metaContent(html, 'og:image');
      if (!audioUrl) audioUrl = extractAudioUrl(html);
    } catch { /* usa defaults */ }
  }

  title = (title || 'Música do Suno').replace(/\s*\|\s*Suno\s*$/i, '').trim();
  audioUrl = audioUrl || CF_FALLBACK + clipId + '.m4a';
  return { title, cover, audioUrl, clipId, contentType: 'm4a-opus' };
}

// ---------- static-mode: Mango rights (relay -> direto -> cors-anywhere) ----------
async function fetchRights(clipId) {
  const body = JSON.stringify({ content_params: { content_id: clipId, content_type: 'clip' } });
  const relay = getRelay();
  const endpoints = [];
  if (relay) endpoints.push(relay + '/rights');
  endpoints.push(RIGHTS_URL);
  endpoints.push('https://cors-anywhere.herokuapp.com/' + RIGHTS_URL);
  let lastErr = 'Falha nos direitos do áudio.';
  for (const ep of endpoints) {
    try {
      const r = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok) { lastErr = 'Falha nos direitos do áudio (' + r.status + ').'; continue; }
      return await r.json();
    } catch { lastErr = 'Não foi possível contactar a API do Suno (configure o relay em ⚙).'; }
  }
  throw new Error(lastErr);
}

// ---------- static-mode: Mango decryption (same as suno.com player) ----------
async function decryptSunoAudio(clipId, audioUrl) {
  const rights = await fetchRights(clipId);
  if (!rights.key || !rights.iv || !rights.glt) throw new Error('Resposta de direitos incompleta.');

  const userKey = sha256(new TextEncoder().encode(rights.glt));
  const aad = new TextEncoder().encode(clipId);
  const unwrap = (s) => {
    const w = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const ct = w.slice(12, w.length - 16);
    const tag = w.slice(w.length - 16);
    const combined = new Uint8Array(ct.length + tag.length);
    combined.set(ct);
    combined.set(tag, ct.length);
    return gcm(userKey, w.slice(0, 12), aad).decrypt(combined);
  };
  const contentKey = unwrap(rights.key);
  const counter = unwrap(rights.iv);

  const ar = await fetch(audioUrl);
  if (!ar.ok) throw new Error('Falha ao baixar o áudio (' + ar.status + ').');
  const enc = new Uint8Array(await ar.arrayBuffer());
  const plain = ctr(contentKey, counter).decrypt(enc);
  return plain;
}

// ---------- resolve ----------
async function resolve() {
  const url = urlInput.value.trim();
  if (!url) {
    setStatus('Cole um link do Suno primeiro.', 'error');
    urlInput.focus();
    return;
  }

  downloadBtn.disabled = true;
  downloadBtnLabel.textContent = 'Buscando...';
  progressBar.style.width = '30%';
  resultCard.classList.add('hidden');
  setStatus('');

  try {
    let data;
    if (SERVER_MODE) {
      const res = await fetch('/api/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao buscar a música.');
    } else {
      data = await staticResolve(url);
    }

    current = data;
    previewAudio = null;
    resultCover.src = data.cover || '';
    resultCover.onerror = () => { resultCover.style.visibility = 'hidden'; };
    resultTitle.textContent = data.title;
    resultSub.textContent = 'Fonte: ' + (data.contentType || 'm4a-opus') + ' · pronto para WAV';
    resultCard.classList.remove('hidden');
    setStatus('Música encontrada. Clique em Baixar WAV.', 'ok');
    progressBar.style.width = '100%';
  } catch (err) {
    setStatus(err.message, 'error');
    progressBar.style.width = '0%';
  } finally {
    downloadBtn.disabled = false;
    downloadBtnLabel.textContent = 'Baixar WAV';
    setTimeout(() => { progressBar.style.width = '0%'; }, 800);
  }
}

// ---------- WAV download ----------
async function downloadWav() {
  if (!current) return resolve();
  wavBtn.disabled = true;

  try {
    if (SERVER_MODE) {
      const q = '/api/wav?u=' + encodeURIComponent(current.audioUrl) + '&title=' + encodeURIComponent(slugify(current.title));
      const res = await fetch(q);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'Falha na conversão (' + res.status + ').');
      }
      triggerDownload(await res.blob(), slugify(current.title) + '.wav');
      setStatus('WAV salvo! Pronto para sua DAW.', 'ok');
    } else {
      setStatus('Descriptografando e convertendo para WAV...', '');
      const plain = current.decrypted || (current.decrypted = await decryptSunoAudio(current.clipId, current.audioUrl));
      let decoded;
      try {
        const ctx = new AudioContext();
        decoded = await ctx.decodeAudioData(plain.slice(0).buffer);
        ctx.close();
      } catch {
        triggerDownload(new Blob([plain], { type: 'audio/mp4' }), slugify(current.title) + '.m4a');
        setStatus('Este browser não decodifica o m4a — o arquivo original (m4a) foi salvo.', 'ok');
        return;
      }
      triggerDownload(audioBufferToWav(decoded), slugify(current.title) + '.wav');
      setStatus('WAV salvo! ' + fmtTime(decoded.duration) + ' · ' + decoded.sampleRate + ' Hz · ' + decoded.numberOfChannels + ' canal(is).', 'ok');
    }
  } catch (err) {
    setStatus('Conversão WAV falhou (' + err.message + ').', 'error');
    try {
      if (SERVER_MODE) {
        const res = await fetch('/api/audio?u=' + encodeURIComponent(current.audioUrl));
        const blob = await res.blob();
        const ext = (current.audioUrl.match(/\.(m4a|mp3|wav|ogg)(\?|$)/i) || [, 'm4a'])[1];
        triggerDownload(blob, slugify(current.title) + '.' + ext);
      } else {
        const plain = current.decrypted || (current.decrypted = await decryptSunoAudio(current.clipId, current.audioUrl));
        triggerDownload(new Blob([plain], { type: 'audio/mp4' }), slugify(current.title) + '.m4a');
      }
    } catch (e) {
      setStatus('Erro: ' + e.message, 'error');
    }
  } finally {
    wavBtn.disabled = false;
  }
}

async function downloadOriginal() {
  if (!current) return;
  origBtn.disabled = true;
  try {
    if (SERVER_MODE) {
      const res = await fetch('/api/audio?u=' + encodeURIComponent(current.audioUrl));
      const blob = await res.blob();
      const ext = (current.audioUrl.match(/\.(m4a|mp3|wav|ogg)(\?|$)/i) || [, 'm4a'])[1];
      triggerDownload(blob, slugify(current.title) + '.' + ext);
      setStatus('Arquivo original (' + ext + ') salvo.', 'ok');
    } else {
      const plain = current.decrypted || (current.decrypted = await decryptSunoAudio(current.clipId, current.audioUrl));
      triggerDownload(new Blob([plain], { type: 'audio/mp4' }), slugify(current.title) + '.m4a');
      setStatus('Arquivo original (m4a) salvo.', 'ok');
    }
  } catch (err) {
    setStatus('Erro: ' + err.message, 'error');
  } finally {
    origBtn.disabled = false;
  }
}

async function togglePreview() {
  if (!current) return;
  if (!previewAudio) {
    let src;
    if (SERVER_MODE) {
      src = '/api/audio?u=' + encodeURIComponent(current.audioUrl);
    } else {
      const plain = current.decrypted || (current.decrypted = await decryptSunoAudio(current.clipId, current.audioUrl));
      src = URL.createObjectURL(new Blob([plain], { type: 'audio/mp4' }));
    }
    previewAudio = new Audio(src);
    previewAudio.addEventListener('ended', () => { previewLabel.textContent = 'Ouvir'; });
  }
  if (previewAudio.paused) {
    try { await previewAudio.play(); previewLabel.textContent = 'Pausar'; }
    catch { setStatus('Não foi possível reproduzir.', 'error'); }
  } else {
    previewAudio.pause();
    previewLabel.textContent = 'Ouvir';
  }
}

downloadBtn.addEventListener('click', resolve);
urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') resolve(); });

// relay settings (static mode)
const relayLink = $('#relayLink');
if (relayLink && !SERVER_MODE) {
  const saved = getRelay();
  if (saved) relayLink.textContent = '⚙ Relay: ' + saved + ' (clique para mudar)';
  relayLink.addEventListener('click', (e) => {
    e.preventDefault();
    const cur = getRelay();
    const v = prompt('URL do relay (Deno Deploy), ex: https://teu-app.deno.dev', cur);
    if (v !== null) {
      localStorage.setItem('suno-relay', v.trim());
      relayLink.textContent = v.trim() ? '⚙ Relay: ' + v.trim() + ' (clique para mudar)' : '⚙ Configurar relay (Deno Deploy) — necessário no site estático';
    }
  });
}
wavBtn.addEventListener('click', downloadWav);
origBtn.addEventListener('click', downloadOriginal);
previewBtn.addEventListener('click', togglePreview);

// ============ Example player ============
const exampleAudio = $('#exampleAudio');
const examplePlay = $('#examplePlay');
const exTime = $('#exTime');
const exDur = $('#exDur');
const waveform = $('#waveform');

const PLAY_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/></svg>';
const PAUSE_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="9" y1="5" x2="9" y2="19"/><line x1="15" y1="5" x2="15" y2="19"/></svg>';

exampleAudio.addEventListener('timeupdate', () => {
  exTime.textContent = fmtTime(exampleAudio.currentTime);
  exDur.textContent = fmtTime(exampleAudio.duration);
});
exampleAudio.addEventListener('loadedmetadata', () => {
  exDur.textContent = fmtTime(exampleAudio.duration);
});
exampleAudio.addEventListener('play', () => { examplePlay.innerHTML = PAUSE_SVG; });
exampleAudio.addEventListener('pause', () => { examplePlay.innerHTML = PLAY_SVG; });

examplePlay.addEventListener('click', () => {
  if (!exampleAudio.src) exampleAudio.src = 'https://vocuno.com/audio/examples/song-neon-drive.mp3';
  if (exampleAudio.paused) exampleAudio.play().catch(() => {});
  else exampleAudio.pause();
});

waveform.addEventListener('click', (e) => {
  if (!exampleAudio.duration) return;
  const rect = waveform.getBoundingClientRect();
  exampleAudio.currentTime = ((e.clientX - rect.left) / rect.width) * exampleAudio.duration;
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    exampleAudio.src = tab.dataset.src;
    exampleAudio.play().catch(() => {});
  });
});

// ============ Mobile menu ============
const menuBtn = $('#menuBtn');
const navLinks = $('#navLinks');
menuBtn.addEventListener('click', () => navLinks.classList.toggle('open'));
navLinks.querySelectorAll('a').forEach((a) =>
  a.addEventListener('click', () => navLinks.classList.remove('open'))
);