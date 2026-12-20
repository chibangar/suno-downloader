// suno-dl — download de músicas do Suno como WAV, 100% em Rust.
// Uso: suno-dl <link do Suno> [saida.wav]
//
// Fluxo: resolve (song link ou share link) -> /api/clip/<id> -> POST /api/mango/rights
//        -> unwrap AES-256-GCM (user key = SHA-256(glt), AAD = clip id)
//        -> AES-128-CTR no audio -> decode AAC (symphonia) -> WAV PCM 16-bit.

use std::io::Cursor;

use aes::Aes128;
use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
use anyhow::{bail, Context, Result};
use base64::Engine;
use sha2::{Digest, Sha256};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{CodecParameters, CODEC_TYPE_AAC, CODEC_TYPE_OPUS, DecoderOptions};
use symphonia::core::errors::Error as SympError;
use symphonia::core::formats::{FormatOptions, FormatReader};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const SUNO_API: &str = "https://studio-api-prod.suno.com";
const CF_FALLBACK: &str = "https://d2lwuy8qc234o3.cloudfront.net/1/clip/";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        println!("suno-dl — baixa música do Suno como WAV");
        println!("Uso: suno-dl <link suno.com/song/... ou suno.com/s/...> [saida.wav]");
        return Ok(());
    }
    let input = &args[0];
    let out_arg = args.get(1).cloned();

    let client = reqwest::Client::builder()
        .user_agent(UA)
        .build()?;

    // 1) resolver clip id
    let clip_id = resolve_clip(&client, input).await?;
    println!("Clip: {}", clip_id);

    // 2) metadados
    let (title, audio_url) = fetch_clip_meta(&client, &clip_id).await?;
    println!("Título: {}", title);
    println!("Áudio: {}", audio_url);

    // 3) direitos Mango
    let rights: serde_json::Value = client
        .post(format!("{SUNO_API}/api/mango/rights"))
        .json(&serde_json::json!({
            "content_params": { "content_id": clip_id, "content_type": "clip" }
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let key_b64 = rights["key"].as_str().context("sem 'key' nos direitos")?;
    let iv_b64 = rights["iv"].as_str().context("sem 'iv' nos direitos")?;
    let glt = rights["glt"].as_str().context("sem 'glt' nos direitos")?;

    // 4) unwrap: user_key = SHA-256(glt); AES-256-GCM
    let mut hasher = Sha256::new();
    hasher.update(glt.as_bytes());
    let user_key: [u8; 32] = hasher.finalize().into();

    let cipher_key = cipher::Key::<Aes256Gcm>::from_slice(&user_key);
    let cipher = Aes256Gcm::new(&cipher_key);
    let unwrap = |s: &str| -> Result<Vec<u8>> {
        let w = b64_decode(s)?;
        if w.len() < 28 { bail!("payload Mango curto"); }
        let (nonce_b, ct_tag) = w.split_at(12);
        let nonce = Nonce::from_slice(nonce_b);
        let payload = Payload { msg: ct_tag, aad: clip_id.as_bytes() };
        cipher
            .decrypt(&nonce, payload)
            .map_err(|_| anyhow::anyhow!("falha no AES-GCM unwrap"))
    };
    let content_key = unwrap(key_b64)?;
    let counter = unwrap(iv_b64)?;
    let key16: [u8; 16] = content_key.as_slice().try_into()
        .map_err(|_| anyhow::anyhow!("content key com {} bytes (esperado 16)", content_key.len()))?;

    // 5) descarregar e descriptografar
    println!("A descarregar áudio...");
    let encrypted = client.get(audio_url).send().await?.error_for_status()?.bytes().await?;
    let plain = aes128_ctr_decrypt(&key16, &counter, &encrypted);
    println!("Descriptografado: {} bytes", plain.len());
    if let Ok(dump) = std::env::var("SUNO_DUMP_M4A") {
        std::fs::write(&dump, &plain)?;
        println!("Dump: {}", dump);
    }

    // 6) decode AAC -> WAV
    println!("A converter para WAV...");
    let (wav, rate, ch) = decode_to_wav(&plain)?;
    let secs = (wav.len() - 44) as f64 / (rate as usize * ch * 2) as f64;
    println!("WAV: {} bytes ({:.1} s, {} Hz, {} canal/is)", wav.len(), secs, rate, ch);

    // 7) gravar
    let out = out_arg.unwrap_or_else(|| format!("{}.wav", sanitize(&title)));
    std::fs::write(&out, &wav)?;
    println!("Salvo em: {}", out);
    Ok(())
}

// ---------- resolve ----------
async fn resolve_clip(client: &reqwest::Client, input: &str) -> Result<String> {
    let url = if input.starts_with("http://") || input.starts_with("https://") {
        input.to_string()
    } else {
        format!("https://{}", input)
    };
    if let Some(id) = find_song_id(&url) { return Ok(id); }

    // share link: seguir redirect e procurar id no HTML final
    let html = client.get(&url).send().await?.error_for_status()?.text().await?;
    find_song_id(&html).context("não foi achar a música neste link")
}

fn find_song_id(haystack: &str) -> Option<String> {
    for marker in ["suno.com/song/", "song/"] {
        if let Some(pos) = haystack.find(marker) {
            let rest = &haystack[pos + marker.len()..];
            let chars: String = rest.chars().take(36).collect();
            if chars.len() == 36
                && chars.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
                && chars.matches('-').count() == 4
            {
                return Some(chars);
            }
        }
    }
    // fallback: "id":"<uuid>"
    if let Some(pos) = haystack.find("\"id\":\"") {
        let rest = &haystack[pos + 6..];
        let chars: String = rest.chars().take(36).collect();
        if chars.len() == 36 && chars.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
            return Some(chars);
        }
    }
    None
}

async fn fetch_clip_meta(client: &reqwest::Client, clip_id: &str) -> Result<(String, String)> {
    let j: serde_json::Value = client
        .get(format!("{SUNO_API}/api/clip/{}", clip_id))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let title = j["display_name"]
        .as_str()
        .or_else(|| j["title"].as_str())
        .unwrap_or("Música do Suno")
        .to_string();
    let audio = j["media_urls"][0]["url"].as_str().map(|s| s.to_string());
    Ok((title, audio.unwrap_or_else(|| format!("{}{}.m4a", CF_FALLBACK, clip_id))))
}

// ---------- crypto ----------
fn b64_decode(s: &str) -> Result<Vec<u8>> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    Ok(base64::engine::general_purpose::STANDARD.decode(&cleaned)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&cleaned))?)
}

/// AES-128-CTR (counter = IV inicial, incrementado como u128 big-endian).
fn aes128_ctr_decrypt(key: &[u8; 16], iv: &[u8], data: &[u8]) -> Vec<u8> {
    use cipher::{Iv, Key, KeyIvInit, StreamCipherCore};
    use ctr::{flavors::Ctr128BE, CtrCore};
    use generic_array::{typenum::U16, GenericArray};
    type Aes128Ctr = CtrCore<Aes128, Ctr128BE>;
    let iv_pad = trunc_pad::<16>(iv);
    let mut c = Aes128Ctr::new(&Key::<Aes128>::from_slice(key), &Iv::<Aes128Ctr>::from_slice(&iv_pad));
    let mut out = data.to_vec();
    let pad = (16 - out.len() % 16) % 16;
    out.resize(out.len() + pad, 0);
    let mut blocks: Vec<GenericArray<u8, U16>> = out
        .chunks_exact(16)
        .map(|ch| GenericArray::clone_from_slice(ch))
        .collect();
    c.apply_keystream_blocks(&mut blocks);
    for (i, b) in blocks.iter().enumerate() {
        out[i * 16..i * 16 + 16].copy_from_slice(b);
    }
    out.truncate(out.len() - pad);
    out
}

fn trunc_pad<const N: usize>(v: &[u8]) -> [u8; N] {
    let mut a = [0u8; N];
    let n = v.len().min(N);
    a[..n].copy_from_slice(&v[..n]);
    a
}

// ---------- Opus/AAC -> WAV ----------
fn decode_to_wav(data: &[u8]) -> Result<(Vec<u8>, u32, usize)> {
    let mss = MediaSourceStream::new(Box::new(Cursor::new(data.to_vec())), Default::default());
    let mut hint = Hint::new();
    hint.with_extension("m4a");

    let mut fmt = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .context("não foi possível abrir o m4a")?
        .format;

    let tracks = fmt.tracks();
    let track = tracks
        .iter()
        .find(|t| t.codec_params.codec == CODEC_TYPE_OPUS)
        .or_else(|| tracks.iter().find(|t| t.codec_params.codec == CODEC_TYPE_AAC))
        .or_else(|| tracks.first())
        .context("sem faixa de áudio")?;
    let track_id = track.id;
    let params = track.codec_params.clone();

    let (pcm, rate, channels_n) = if params.codec == CODEC_TYPE_OPUS {
        opus_to_pcm(&mut *fmt, track_id, &params)?
    } else {
        aac_to_pcm(&mut *fmt, track_id, data, &params)?
    };
    if pcm.is_empty() { bail!("áudio vazio"); }

    let byte_rate = rate * channels_n as u32 * 2;
    let block_align = channels_n as u16 * 2;
    let data_len = (pcm.len() * 2) as u32;

    let mut wav = Vec::with_capacity(44 + pcm.len() * 2);
    let mut header = [0u8; 44];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&(data_len + 36).to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&(channels_n as u16).to_le_bytes());
    header[24..28].copy_from_slice(&rate.to_le_bytes());
    header[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    header[32..34].copy_from_slice(&block_align.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&header);
    for v in &pcm {
        wav.extend_from_slice(&v.to_le_bytes());
    }
    Ok((wav, rate, channels_n))
}

/// Opus (dentro de MP4): decodifica com opus-decoder (puro Rust), 48 kHz.
fn opus_to_pcm(
    fmt: &mut dyn FormatReader,
    track_id: u32,
    params: &CodecParameters,
) -> Result<(Vec<i16>, u32, usize)> {
    use opus_decoder::OpusDecoder;

    // OpusHead: magic(8) version(1) channel_count(1) pre_skip(u16 LE) ...
    let head = params.extra_data.as_deref().context("sem OpusHead (extra data)")?;
    if head.len() < 12 || &head[..8] != b"OpusHead" { bail!("OpusHead inválido"); }
    let channels = head[9] as usize;
    let pre_skip = u16::from_le_bytes([head[10], head[11]]) as usize;
    if channels == 0 || channels > 2 { bail!("canais Opus inválidos: {}", channels); }
    let rate = 48000u32;
    let mut dec = OpusDecoder::new(rate, channels).context("falha no decoder Opus")?;

    let mut pcm: Vec<i16> = Vec::new();
    let mut buf = vec![0i16; 5760 * channels]; // 120 ms @ 48 kHz
    loop {
        let packet = match fmt.next_packet() {
            Ok(p) => p,
            Err(SympError::ResetRequired) => continue,
            Err(SympError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != track_id { continue; }
        let n = dec.decode(&packet.data, &mut buf, false).context("falha no decode Opus")?;
        pcm.extend_from_slice(&buf[..n * channels]);
    }
    // pre-skip do OpusHead (amostras de encoder a descartar)
    let skip = pre_skip * channels;
    if skip < pcm.len() { pcm.drain(..skip); }
    Ok((pcm, rate, channels))
}

/// AAC (dentro de MP4): decodifica com symphonia.
fn aac_to_pcm(
    fmt: &mut dyn FormatReader,
    track_id: u32,
    data: &[u8],
    params: &CodecParameters,
) -> Result<(Vec<i16>, u32, usize)> {
    // fallback: parsing do box 'mp4a' (o iso8601 por vezes não preenche canais)
    let (rate1, ch1) = mp4a_params(data).unwrap_or((0, 0));
    let mut params = params.clone();
    params.for_codec(CODEC_TYPE_AAC);
    if params.sample_rate.is_none() && rate1 > 0 { params.with_sample_rate(rate1); }
    if params.channels.is_none() && ch1 > 0 {
        use symphonia::core::audio::Channels;
        params.with_channels(Channels::from_bits_truncate((1u32 << ch1) - 1));
    }
    let mut decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .context("falha no decoder AAC")?;

    let mut pcm: Vec<i16> = Vec::new();
    let mut spec_rate = params.sample_rate;
    let mut spec_channels = params.channels;
    loop {
        let packet = match fmt.next_packet() {
            Ok(p) => p,
            Err(SympError::ResetRequired) => continue,
            Err(SympError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != track_id { continue; }
        let buf = decoder.decode(&packet)?;
        if spec_rate.is_none() { spec_rate = Some(buf.spec().rate); }
        if spec_channels.is_none() { spec_channels = Some(buf.spec().channels); }
        let mut sb = SampleBuffer::<f32>::new(buf.capacity() as u64, *buf.spec());
        sb.copy_interleaved_ref(buf);
        for s in sb.samples() {
            let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            pcm.push(v);
        }
    }
    let rate = spec_rate.context("sem sample rate")?;
    let channels = spec_channels.context("sem canais")?;
    Ok((pcm, rate, channels.count()))
}

/// Lê sample rate e nº de canais do box 'mp4a' (AudioSampleEntry).
fn mp4a_params(data: &[u8]) -> Option<(u32, u16)> {
    let pos = find_subslice(data, b"mp4a")?;
    if pos + 48 > data.len() { return None; }
    // após o fourcc: 6 reserved + 4 dri + 16 reserved -> channelcount em pos+30
    let ch = u16::from_be_bytes(data[pos + 30..pos + 32].try_into().ok()?);
    // samplerate em pos+44 (fixed 16.16 -> parte alta = Hz)
    let rate = u32::from_be_bytes(data[pos + 44..pos + 48].try_into().ok()?) >> 16;
    if rate > 0 && rate < 192000 && ch > 0 && ch <= 8 { Some((rate, ch)) } else { None }
}

fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if hay.len() < needle.len() { return None; }
    (0..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
}

fn sanitize(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() { "suno".to_string() } else { trimmed.to_string() }
}