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

## 1b. Tanpa terminal: lewat dashboard Cloudflare

Akun Cloudflare Anda sudah terhubung ke GitHub, jadi seluruh langkah di bawah
bisa dikerjakan dari browser. Tidak perlu memasang apa pun.

1. **Storage & Databases → D1 SQL database → Create** → nama `quotedesk`.
   Buka database itu, salin **Database ID**.
2. **Storage & Databases → KV → Create namespace** → nama `quotedesk-files`.
   KV gratis dan tidak meminta nomor kartu. R2 tidak wajib.
3. Di GitHub, buka `wrangler.selfhost.toml` → **Edit** → ganti
   `GANTI_DENGAN_DATABASE_ID` dengan Database ID tadi → **Commit**.
4. **Workers & Pages → Create → Workers → Import a repository** → pilih
   `revaldoovaldoo/Aplikasi-prospek`, branch `main`.
   - Build command: `npm run build:site`
   - Deploy command: `npx wrangler deploy --config wrangler.selfhost.toml`
5. Setelah build pertama, salin alamat Worker
   (`https://ispmanagement.pane-asnet.workers.dev`). Isi alamat itu di
   `APP_ORIGIN` pada `wrangler.selfhost.toml`, lalu **Retry build**.
6. **Worker → Settings → Variables and Secrets** → tambah sebagai secret:
   `EXA_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `TELEGRAM_BOT_TOKEN`,
   `ROBOT_CRON_SECRET`. Tanpa ini halaman tetap terbuka, tetapi robot AI dan
   Telegram tidak jalan.
7. Isi `FREEBUFF_CLIENT_ID` seperti langkah 7 di bawah, lalu build ulang.

Halaman pertama akan meminta login. Selama `FREEBUFF_CLIENT_ID` masih
placeholder, aplikasi menolak membuka data.

## 2. Buat database dan penyimpanan berkas

```bash
npx wrangler login
npx wrangler d1 create quotedesk
npx wrangler kv namespace create quotedesk-files
```

Perintah pertama menampilkan `database_id`. Catat nilainya, lalu salin `id`
dari namespace KV.

PDF disimpan di KV. Kuota gratisnya 1 GB, satu nilai maksimal 25 MB, dan
1.000 tulis per hari. Itu cukup untuk penawaran dan PO. Kalau nanti R2 aktif
(tanpa biaya untuk pemakaian kecil, tetapi R2 meminta kartu), tambahkan
binding `FILES`. Worker memakai R2 lebih dulu dan KV sebagai cadangan.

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

[[kv_namespaces]]
binding = "FILES_KV"
id = "GANTI-DENGAN-KV-NAMESPACE-ID"

# Opsional: aktifkan hanya kalau R2 sudah aktif di akun Anda.
# [[r2_buckets]]
# binding = "FILES"
# bucket_name = "quotedesk-files"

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
migrasi manual. URL sementara berbentuk `https://ispmanagement.pane-asnet.workers.dev`.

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

**Pilihan B — satu kata sandi pemilik (paling cocok untuk HP).**
Tidak perlu akun Freebuff. Buat satu secret bernama `OWNER_PASSWORD`:

```bash
npx wrangler secret put OWNER_PASSWORD --config wrangler.selfhost.toml
```

Selama secret itu ada, aplikasi memakai halaman `/auth/freebuff/signin` yang
diarahkan ke `/auth/owner`. Halaman itu meminta kata sandi, lalu menyimpan sesi
30 hari di cookie `HttpOnly`. Enam percobaan salah per 10 menit akan ditolak.
Hapus secret itu untuk kembali memakai login Freebuff.

Kata sandi bisa diganti dari HP: buka **Profil** → **Ubah Password log-in**.
Kata sandi baru minimal 8 karakter dan disimpan sebagai hash PBKDF2 di tabel
`owner_settings` D1. Setelah penggantian pertama, nilai secret
`OWNER_PASSWORD` tidak dipakai lagi. Kata sandi yang sama juga membuka
**Password PO** (jumlah komisi), jadi PIN 6 digit tidak diperlukan.
Penggantian butuh 2 panggilan PBKDF2; Workers gratis menolak di atas 100.000
iterasi, jadi angka itu dipakai.

**Pilihan C — login Freebuff.**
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
crons = ["* * * * 1-6"]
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
| Password login | `OWNER_PASSWORD` lalu diubah di Profil (hash di D1) |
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
