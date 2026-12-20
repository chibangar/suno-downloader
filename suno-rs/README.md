# suno-dl — download de músicas do Suno em WAV, 100% em Rust

CLI que baixa uma música do Suno (link `suno.com/song/...` ou link de partilha
`suno.com/s/...`) e converte para WAV PCM 16-bit, sem Node, sem ffmpeg, sem
dependências externas — só Rust.

## Uso

```
suno-dl <link do Suno> [saida.wav]
```

Exemplos:

```
suno-dl https://suno.com/song/6c2a0aad-e056-4f74-93a0-f2a4ffc44b71
suno-dl https://suno.com/s/KOsjD3sC38V5UA23 musica.wav
```

Sem o segundo argumento, o ficheiro é gravado como `<título>.wav` no diretório
atual.

## Como funciona

1. **Resolve** o clip id: link direto `/song/<uuid>` ou, para links `/s/`,
   segue o redirect e extrai o id do HTML final.
2. **Metadados**: `GET https://studio-api-prod.suno.com/api/clip/<id>` →
   título + URL do áudio (CloudFront m4a).
3. **Direitos Mango**: `POST /api/mango/rights` → `{key, iv, glt}` (base64).
4. **Unwrap AES-256-GCM**: user key = SHA-256(glt), nonce = primeiros 12 bytes,
   AAD = clip id → content key (16 bytes) + counter CTR.
5. **Descarga e decrypt**: áudio CloudFront → AES-128-CTR → m4a/MP4.
6. **Decode**: o Suno entrega **Opus dentro de MP4** (nem sempre AAC) — o
   decoder usa `opus-decoder` (puro Rust, RFC 8251) com o OpusHead do extradata;
   faixas AAC caem para o decoder AAC do symphonia.
7. **WAV**: cabeçalho RIFF + PCM 16-bit little-endian, 48 kHz estéreo.

Debug: `SUNO_DUMP_M4A=caminho.m4a suno-dl <link>` grava o m4a descriptografado.

## Build

```
cargo build --release
```

Binário em `target/release/suno-dl.exe` (Windows) ou `target/release/suno-dl`.

## Dependências

- `reqwest` (rustls) — HTTP
- `aes`, `aes-gcm`, `cipher`, `ctr`, `sha2`, `base64` — crypto Mango
- `symphonia` (AAC/MP4 demux) + `opus-decoder` — decode
- `tokio` — async

## Notas

- Funciona com música pública do Suno (sem login).
- Links de partilha `/s/` são resolvidos via redirect do próprio suno.com —
  não precisam de proxy/CORS porque o binário faz as chamadas server-side.
- O decoder Opus faz pre-skip conforme o OpusHead (amostras de encoder).