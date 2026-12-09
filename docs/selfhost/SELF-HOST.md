# Menjalankan QuoteDesk ASNET di server dan domain sendiri

Panduan ini memindahkan aplikasi ke akun Cloudflare milik Anda. Yang berubah
hanya alamat web, ID login, dan password login. Kode aplikasi tidak diubah.

Berkas `app-export.json` di folder ini berisi ringkasan lengkap aplikasi:
binding, variabel, secret, tabel, rute API, dan jadwal robot.

## 1. Siapkan komputer

Butuh Node.js 20 atau lebih baru dan akun Cloudflare gratis.

```bash
git clone https://github.com/revaldoovaldoo/Aplikasi-prospek.git
cd Aplikasi-prospek
npm ci
npm run build:site
```

Hasil build: `deploy/worker.js` dan folder `dist/`.

## 2. Buat database dan penyimpanan berkas

```bash
npx wrangler login
npx wrangler d1 create quotedesk
npx wrangler r2 bucket create quotedesk-files
```

Perintah pertama menampilkan `database_id`. Catat nilainya.

## 3. Buat wrangler.toml

Buat berkas `wrangler.toml` di akar proyek:

```toml
name = "quotedesk"
main = "worker/index.js"
compatibility_date = "2026-10-23"

[assets]
directory = "./dist"
binding = "ASSETS"
run_worker_first = true
not_found_handling = "single-page-application"

[[d1_databases]]
binding = "DB"
database_name = "quotedesk"
database_id = "GANTI-DENGAN-DATABASE-ID"

[[r2_buckets]]
binding = "FILES"
bucket_name = "quotedesk-files"

[vars]
APP_ORIGIN = "https://prospek.domain-anda.com"
FREEBUFF_ISSUER = "https://freebuff.com/oidc"
FREEBUFF_CLIENT_ID = "GANTI-DENGAN-CLIENT-ID-ANDA"
```

Kalau memakai `worker/index.js` langsung, Worker membundel dependensi sendiri
dan `compatibility_date` di atas sudah cocok dengan `sites.manifest.json`.
Kalau memakai bundel hasil build, ganti `main` menjadi `deploy/worker.js`.

## 4. Pasang secret

Jalankan satu perintah per kunci. Tempel nilainya saat diminta.

```bash
npx wrangler secret put EXA_API_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ROBOT_CRON_SECRET
```

Cara mendapat kunci gratis ada di `docs/free-ai-apis.md`. Tidak ada yang wajib
berbayar. Screening sanksi (OFAC SDN/ALT + UN Consolidated) tidak butuh secret
sama sekali; ia mengunduh daftar resmi sendiri dari dalam Worker.

## 5. Deploy

```bash
npx wrangler deploy
```

Worker membuat semua tabel otomatis pada permintaan pertama. Tidak ada
migrasi manual. URL sementara berbentuk `https://quotedesk.<subdomain>.workers.dev`.

## 6. Pasang domain sendiri

1. Cloudflare Dashboard → **Workers & Pages** → `quotedesk` → **Settings** →
   **Domains & Routes** → **Add custom domain**.
2. Masukkan `prospek.domain-anda.com`. Cloudflare membuat DNS record otomatis
   bila domain dikelola di akun yang sama.
3. Setelah aktif, ubah `APP_ORIGIN` di `wrangler.toml` menjadi alamat itu,
   lalu `npx wrangler deploy` lagi. Webhook Telegram memakai nilai ini.

## 7. Atur login

Ada dua pilihan. Keduanya hanya mengubah konfigurasi, bukan kode.

**Pilihan A — Cloudflare Access (paling sederhana).**
Dashboard → **Zero Trust** → **Access** → **Applications** → **Add
application** → **Self-hosted**. Isi domain tadi, lalu buat satu policy
`Allow` untuk e-mail Anda. Access gratis sampai 50 pengguna. Login memakai
e-mail dan kode sekali pakai dari Cloudflare; tidak ada password yang
disimpan aplikasi.

**Pilihan B — login Freebuff.**
Buat client OIDC baru di akun Freebuff Anda, lalu isi `FREEBUFF_CLIENT_ID`,
`FREEBUFF_ISSUER`, dan `APP_ORIGIN` di `wrangler.toml`. Ini jalur yang sama
dengan aplikasi sekarang. ID login dan password mengikuti akun Freebuff Anda.

## 8. Nyalakan robot 24 jam

1. Buka **GitHub** → repositori Anda → **Settings** → **Secrets and
   variables** → **Actions** → **Variables**, tambah `ROBOT_SITE_URL` berisi
   `https://prospek.domain-anda.com` (sesuaikan nama variabel di workflow).
2. Buka **Actions** → **Corporate robot** → **Run workflow**.
3. Endpoint `/api/corporate/robot/cron-health` harus membalas `ok: true`.

Alternatif gratis tanpa GitHub Actions: cron Cloudflare di `wrangler.toml`.

```toml
[triggers]
crons = ["*/15 * * * *"]
```

Cron itu memanggil Worker yang sama; handler `/api/corporate/robot/cron`
tetap butuh `Authorization: Bearer $ROBOT_CRON_SECRET` bila dipanggil dari
luar. Untuk cron internal, pakai `/api/corporate/robot/cron-oidc`.

## 9. Pindahkan data lama (opsional)

Data lama ada di database situs Freebuff dan tidak bisa diekspor otomatis
selama situs di-pause. Setelah situs hidup lagi:

1. Buka aplikasi lama, masuk sebagai pemilik.
2. Unduh data lewat menu profil (**Ekspor data**) bila tersedia, atau salin
   isi `app_state` dari D1 lama.
3. Impor ke aplikasi baru lewat **Impor data** di menu profil.

Tabel robot (`corporate_leads`, `corporate_robot_jobs`, outbox) dibuat ulang
otomatis dari pekerjaan berikutnya; yang perlu dipindah adalah data Prospek,
penawaran, PO, dan BAST.

## 10. Daftar perubahan saat pindah

| Yang berubah | Di mana |
| --- | --- |
| Alamat web | `APP_ORIGIN` + custom domain |
| ID login | `FREEBUFF_CLIENT_ID` atau policy Cloudflare Access |
| Password login | Akun penyedia login (bukan di aplikasi) |
| Database | `database_id` dan `bucket_name` |
| Tujuan Telegram | Panel Robot AI → Deteksi chat ID |

Tidak ada perubahan kode, nama tabel, atau format data.

## 11. Periksa setelah deploy

1. Buka alamat baru. Halaman login muncul.
2. Masuk. Data Prospek, Penawaran, PO, dan BAST tampil.
3. Buka **Robot AI**. Tiga tim tampil: 2 Finding, 4 Klarifikasi, 2 Publish.
4. Kirim pesan ke bot Telegram Anda. AI Leader harus menjawab.
5. Tunggu satu lead selesai. Pesan Telegram berakhir dengan
   `Status : Need to call` dan lead yang sama muncul di Prospek.

## Catatan kuota

Situs lama di-pause karena batas baca D1 terlampaui (50 juta baris). Aplikasi
ini sudah memakai audit berindeks, cache 30 menit, dan throttle rekonsiliasi.
Tetap pantau **Sites/Cloudflare → Usage** pada minggu pertama. Satu tick robot
membaca paling banyak beberapa ratus baris bila tidak ada antrean.
