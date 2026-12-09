# API gratis untuk Robot AI

Robot memakai lima layanan. Semuanya punya jalur gratis. Tidak ada langganan
berbayar yang wajib. Simpan setiap kunci di Sites → Secrets (atau
`npx wrangler secret put NAMA`) — jangan simpan di file.

| Secret | Layanan | Dipakai oleh | Batas gratis |
| --- | --- | --- | --- |
| `EXA_API_KEY` | Exa Search + Exa Answer | Finding Agent 2, Klarifikasi | Kredit awal gratis |
| `GEMINI_API_KEY` | Google Gemini (AI Studio) | AI Leader (cadangan) | Kuota harian gratis |
| `GROQ_API_KEY` | Groq | AI Leader (cadangan kedua) | Kuota harian gratis |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot API | Publisher Agent 1 | Gratis, tanpa batas biaya |
| _(tidak perlu kunci)_ | OFAC SDN/ALT + UN Consolidated | Screening & Gate | Gratis, tanpa kuota dan tanpa pendaftaran |

Data pendukung tidak butuh kunci: OpenStreetMap Overpass untuk daftar
perusahaan/hotel/sekolah, Nominatim untuk geocoding, dan DNS/RDAP publik
untuk OpenOSINT. Semua dipanggil dari Worker.

## 1. Exa (pencarian web dan jawaban bersitasi)

1. Buka https://dashboard.exa.ai dan daftar dengan e-mail.
2. Buka **API Keys** → **Create key**.
3. Salin kunci, simpan sebagai secret `EXA_API_KEY`.

Tanpa kunci ini Finding Agent 2 dan tiga agen Klarifikasi berbasis Exa
dilewati. Robot tetap berjalan memakai website resmi dan OpenStreetMap.

## 2. Google Gemini (AI Leader gratis)

1. Buka https://aistudio.google.com/apikey.
2. Masuk dengan akun Google, lalu **Create API key**.
3. Salin, simpan sebagai `GEMINI_API_KEY`.

Model gratis: `gemini-2.0-flash` (bisa diganti lewat variabel `GEMINI_MODEL`).
Kartu kredit tidak diminta. Kuota gratis dibatasi per menit dan per hari;
kalau habis, AI Leader memakai Groq.

## 3. Groq (cadangan kedua AI Leader)

1. Buka https://console.groq.com/keys.
2. Daftar, lalu **Create API Key**.
3. Simpan sebagai `GROQ_API_KEY`.

Model gratis: `llama-3.3-70b-versatile` (bisa diganti lewat `GROQ_MODEL`).

Urutan AI Leader: `JENOVA_API_KEY` bila ada → `GEMINI_API_KEY` →
`GROQ_API_KEY`. `JENOVA_API_KEY` tidak wajib; robot berjalan penuh tanpa
kunci itu. Kode: `worker/leader.js` (`askLeaderModel`, `askFreeLeader`).

## 4. Telegram (Publisher Agent 1)

1. Buka https://t.me/BotFather, kirim `/newbot`.
2. Ikuti dua pertanyaan nama bot dan username.
3. BotFather memberi token. Simpan sebagai `TELEGRAM_BOT_TOKEN`.
4. Kirim satu pesan ke bot Anda, lalu buka Robot AI → **Deteksi chat ID**.
   Chat ID tersimpan di database dan dipakai Publisher Agent 1.

## 5. Screening sanksi (tanpa kunci, tanpa kuota)

Tidak ada yang perlu didaftarkan atau dibayar. Screening & Gate mengunduh
tiga daftar resmi langsung dari sumbernya:

| Daftar | Sumber | Format |
| --- | --- | --- |
| OFAC SDN + alias | `https://data.opensanctions.org/datasets/latest/us_ofac_sdn/names.txt` | teks, 1,4 MB |
| UN Consolidated | `https://scsanctions.un.org/resources/xml/en/name/consolidated.xml` | XML, 2,2 MB |
| Cadangan nama PBB | `https://data.opensanctions.org/datasets/latest/un_sc_sanctions/names.txt` | teks |

Situs Treasury menolak koneksi dari Cloudflare (HTTP 525), jadi daftar OFAC
dibaca dari salinan OpenSanctions di CDN Cloudflare. Isinya nama dan alias
yang sama.

Nama perusahaan dan nama PIC dicocokkan di dalam Worker, jadi tidak dikirim
ke pihak ketiga. Daftar disimpan di memori isolate selama 12 jam.

Variabel opsional: `SCREENING_THRESHOLD` (bawaan 0.88) dan
`SCREENING_DISABLED=1` untuk mematikan sementara. Lead yang cocok tetap
menunggu konfirmasi manusia; robot tidak menandainya `clear`.

## Yang tidak dipakai

Tidak ada provider WormGPT, FraudGPT, GhostGPT, HackerGPT, atau Hexstrike.
Robot hanya membaca halaman publik, tidak membuka area login, CCTV, atau akun
sosial media pribadi.

## Cara cek kunci sudah terbaca

Buka halaman **Robot AI**. Setiap agen menampilkan status aktif/nonaktif.
Baris catatan di bawah daftar tim juga menyebut secret yang belum terpasang.
