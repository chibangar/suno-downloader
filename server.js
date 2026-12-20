const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON inválido.' });
  }
  next(err);
});
app.use(express.static(path.join(__dirname, 'public')));

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// ---------- helpers ----------

function normalizeSunoUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!/(^|\.)suno\.com$/i.test(url.hostname)) return null;
  return url;
}

function metaContent(html, prop) {
  const re = new RegExp(
    `<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`
  );
  const m = html.match(re);
  return m ? m[1] : null;
}

function extractAudio(html) {
  // RSC payload uses escaped quotes: \"media_urls\":[{\"url\":\"https://...\"}]
  const flat = html.replace(/\\"/g, '"');

  // 1) media_urls array (preferred: progressive delivery, works without login)
  const mediaBlock = flat.match(/"media_urls":\[(.*?)\]/);
  if (mediaBlock) {
    const urls = [];
    const re = /"url":"(https:\/\/[^"]+?)"/g;
    let m;
    while ((m = re.exec(mediaBlock[1])) !== null) {
      const u = m[1];
      const typeMatch = mediaBlock[1].slice(m.index).match(/"content_type":"([^"]+)"/);
      urls.push({ url: u, contentType: typeMatch ? typeMatch[1] : '' });
    }
    // prefer audio containers over video (mp4)
    const audio = urls.find((x) => /\.(m4a|mp3|wav|ogg|opus)(\?|$)/i.test(x.url)) || urls[0];
    if (audio && !/forbidden/i.test(audio.url)) return audio;
  }

  // 2) audio_url field (sometimes "https://studio-api.prod.suno.com/api/forbidden")
  const au = flat.match(/"audio_url":"(https:\/\/[^"]+)"/);
  if (au && !/forbidden/i.test(au[1]) && /\.(m4a|mp3|wav|ogg)(\?|$)/i.test(au[1])) {
    return { url: au[1], contentType: '' };
  }

  // 3) generic scan for clip URLs on Suno CDNs
  const generic = flat.match(
    /https:\/\/(?:cdn1\.suno\.ai|d2lwuy8qc234o3\.cloudfront\.net|[a-z0-9]+\.cloudfront\.net)\/[^"\s]+?\.(?:m4a|mp3|wav|ogg)/i
  );
  if (generic) return { url: generic[0], contentType: '' };

  return null;
}

async function fetchPage(url) {
  const res = await fetch(url.href, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
  });
  const html = await res.text();
  return { html, finalUrl: res.url || url.href };
}

// ---------- Suno "Mango" decryption ----------
// Suno's progressive CDN payload is AES-128-CTR encrypted. The same scheme the
// suno.com player uses: POST /api/mango/rights (anonymous) returns wrapped
// key/iv + guest token (glt); user key = SHA-256(glt); AES-GCM unwrap with
// AAD = clip id; decrypt audio with AES-CTR using the unwrapped key/counter.

function clipIdFromUrl(url) {
  const m = String(url.pathname || '').match(/\/clip\/([0-9a-fA-F-]{8,})\.[a-z0-9]+/i);
  return m ? m[1] : null;
}

function isMangoAudio(url) {
  return /(^|\.)cloudfront\.net$/i.test(url.hostname) && !!clipIdFromUrl(url);
}

async function fetchDecryptedSunoAudio(url) {
  const clipId = clipIdFromUrl(url);
  const r = await fetch('https://studio-api-prod.suno.com/api/mango/rights', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ content_params: { content_id: clipId, content_type: 'clip' } }),
  });
  if (!r.ok) throw new Error('rights HTTP ' + r.status);
  const rights = await r.json();
  if (!rights.key || !rights.iv || !rights.glt) throw new Error('resposta de direitos incompleta');

  const userKey = crypto.createHash('sha256').update(rights.glt, 'utf8').digest();
  const unwrap = (b64) => {
    const w = Buffer.from(b64, 'base64');
    const nonce = w.subarray(0, 12);
    const ct = w.subarray(12, w.length - 16);
    const tag = w.subarray(w.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', userKey, nonce);
    d.setAAD(Buffer.from(clipId, 'utf8'));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  };

  const contentKey = unwrap(rights.key); // 16 bytes
  const counter = unwrap(rights.iv); // 16-byte CTR block

  const audioRes = await fetch(url.href, {
    headers: { 'User-Agent': UA, Accept: '*/*' },
    redirect: 'follow',
  });
  if (!audioRes.ok) throw new Error('audio HTTP ' + audioRes.status);
  const encrypted = Buffer.from(await audioRes.arrayBuffer());

  const dec = crypto.createDecipheriv('aes-128-ctr', contentKey, counter);
  const plain = Buffer.concat([dec.update(encrypted), dec.final()]);

  // sanity check: MP4 containers have "ftyp" at offset 4; if absent, the
  // payload wasn't CTR-encrypted — hand back the raw bytes.
  const looksLikeMp4 = plain.length > 8 && plain.subarray(4, 8).toString('latin1') === 'ftyp';
  return looksLikeMp4 ? plain : encrypted;
}

// ---------- routes ----------

// Resolve a Suno link -> metadata + audio URL
app.post('/api/resolve', async (req, res) => {
  try {
    const url = normalizeSunoUrl(req.body && req.body.url);
    if (!url) {
      return res.status(400).json({
        error: 'Cole um link do Suno: suno.com/song/... ou suno.com/s/...',
      });
    }

    const { html, finalUrl } = await fetchPage(url);

    const audio = extractAudio(html);
    if (!audio) {
      return res.status(404).json({
        error:
          'Não foi achar o áudio nesta página. A música pode ser privada ou excluída.',
      });
    }

    const title =
      metaContent(html, 'og:title') ||
      (html.match(/<title>([^<]+)<\/title>/) || [])[1] ||
      'Música do Suno';
    const cover = metaContent(html, 'og:image') || null;

    res.json({
      title: title.replace(/\s*\|\s*Suno\s*$/i, '').trim(),
      cover,
      audioUrl: audio.url,
      contentType: audio.contentType,
      pageUrl: finalUrl,
    });
  } catch (err) {
    console.error('resolve error:', err.message);
    res.status(502).json({ error: 'Falha ao buscar a página do Suno. Tente novamente.' });
  }
});

// Proxy the audio bytes (avoids CORS, lets the browser decode + convert to WAV)
const ALLOWED_HOST = /(^|\.)suno\.(ai|com)$|(^|\.)cloudfront\.net$/i;

app.get('/api/audio', async (req, res) => {
  try {
    const target = new URL(String(req.query.u || ''));
    if (!ALLOWED_HOST.test(target.hostname)) {
      return res.status(400).json({ error: 'Host não permitido.' });
    }

    if (isMangoAudio(target)) {
      const plain = await fetchDecryptedSunoAudio(target);
      res.set('Content-Type', 'audio/mp4');
      res.set('Cache-Control', 'no-store');
      res.end(plain);
      return;
    }

    const r = await fetch(target.href, {
      headers: { 'User-Agent': UA, Accept: '*/*' },
      redirect: 'follow',
    });
    if (!r.ok) return res.status(502).json({ error: 'Falha ao baixar o áudio (' + r.status + ').' });
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.set('Cache-Control', 'no-store');
    Readable.fromWeb(r.body).pipe(res);
  } catch (err) {
    console.error('audio proxy error:', err.message);
    res.status(502).json({ error: 'Falha ao baixar o áudio.' });
  }
});

// Server-side WAV conversion via ffmpeg (works regardless of browser codec support)
app.get('/api/wav', async (req, res) => {
  const stamp = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const tmpIn = path.join(os.tmpdir(), 'suno-dl-' + stamp + '.audio');
  const tmpOut = path.join(os.tmpdir(), 'suno-dl-' + stamp + '.wav');
  try {
    const target = new URL(String(req.query.u || ''));
    if (!ALLOWED_HOST.test(target.hostname)) {
      return res.status(400).json({ error: 'Host não permitido.' });
    }

    let audioBytes;
    if (isMangoAudio(target)) {
      audioBytes = await fetchDecryptedSunoAudio(target);
    } else {
      const r = await fetch(target.href, {
        headers: { 'User-Agent': UA, Accept: '*/*' },
        redirect: 'follow',
      });
      if (!r.ok) return res.status(502).json({ error: 'Falha ao baixar o áudio (' + r.status + ').' });
      audioBytes = Buffer.from(await r.arrayBuffer());
    }

    fs.writeFileSync(tmpIn, audioBytes);

    const ffmpegResult = await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-i', tmpIn,
        '-f', 'wav',
        tmpOut,
        '-y',
      ]);
      let errOut = '';
      ff.stderr.on('data', (d) => { errOut += String(d); });
      ff.on('error', reject);
      ff.on('close', (code) =>
        code === 0 ? resolve(errOut) : reject(new Error(errOut.slice(0, 300) || 'ffmpeg saiu com código ' + code))
      );
    });

    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
      throw new Error('ffmpeg não gerou o WAV. ' + String(ffmpegResult).slice(0, 200));
    }

    const title = String(req.query.title || 'suno').replace(/["\r\n]/g, '').slice(0, 80) || 'suno';
    res.set('Content-Type', 'audio/wav');
    res.set('Content-Disposition', 'attachment; filename="' + title + '.wav"');
    res.set('Cache-Control', 'no-store');

    // await the pipe so `finally` doesn't delete the temp file mid-stream
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(tmpOut);
      rs.on('error', reject);
      rs.pipe(res);
      res.on('finish', resolve);
      res.on('error', reject);
    });
  } catch (err) {
    console.error('wav error:', err.message);
    if (!res.headersSent) res.status(502).json({ error: 'Falha na conversão para WAV.' });
  } finally {
    fs.unlink(tmpIn, () => {});
    fs.unlink(tmpOut, () => {});
  }
});

app.listen(PORT, () => {
  console.log(`Suno Downloader rodando em http://localhost:${PORT}`);
});