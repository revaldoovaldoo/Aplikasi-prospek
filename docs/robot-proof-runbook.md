# Runbook: deploy perbaikan robot + bukti lead tertarget

Dipakai begitu situs hidup lagi. Situs di-pause platform karena `d1Reads`
menembus 50.000.000; reset otomatis **1 Desember 2026**. Jangan mencoba deploy
berulang selama masih `exhausted: true` — deploy yang ditolak tidak memulihkan
apa pun.

## 1. Cek kuota

- `sites_inspect` environment `preview` (site `c18b594d-319b-4283-9820-3f22076ae9aa`).
- Lanjut hanya bila `quota.exhausted` bernilai `false`.
- `curl -I https://site-112732548e6d4039b0803f571aea6817.freebuff.page` harus
  tidak lagi 429.

## 2. Bangun dan uji

```bash
npm ci            # hanya bila node_modules kosong (restore workspace)
npm test          # semua tes harus lulus
npm run build:site # tsc + vite build + esbuild worker → deploy/worker.js
```

## 3. Deploy preview

- `sites_deploy` → site `c18b594d-319b-4283-9820-3f22076ae9aa`,
  environment `preview`, `manifestPath: sites.manifest.json`, `requestId` baru.
- `sites_inspect` → pastikan `published: true` dan `deployed_at` terbaru.
- Bila environment sempat di-unpublish: `sites_set_published` dengan
  `published: true` (kode dan data tetap tersimpan).

Yang ikut terpasang dari commit terakhir:

| Perubahan | Efek |
| --- | --- |
| Retry riset 10 menit (bukan 2 jam) | 59 lead macet cepat diriset ulang, gate tetap diperiksa penuh |
| Rekonsiliasi memakai gate Publish yang sama | Lead gagal gate tidak lagi ditarik bolak-balik ke `publish_prospect` |
| Audit tanpa `LEFT JOIN` outbox + `OR o.status = 'sent'` | Satu pemindaian kecil, bukan pemindaian penuh tabel outbox tiap audit |
| Penanda throttle di `corporate_meta` | Tidak ada tabel baru; rekonsiliasi tetap maksimal tiap 30 menit |
| Ringkasan audit sync + riwayat disimpan di `corporate_meta` | Polling status tidak mengaudit ulang lead maupun `app_state`; cache dikosongkan begitu ada lead tertulis ke Prospek lalu diisi ulang oleh status pada run yang sama |

## 4. Bukti lead tertarget

Ambil header `Cookie` sesi login dari DevTools (Network → request
`/api/corporate/robot`), lalu:

```bash
ROBOT_COOKIE='<cookie>' node scripts/prove-lead.mjs
# riset ulang penuh dari Finding:
ROBOT_COOKIE='<cookie>' node scripts/prove-lead.mjs --restart
```

Skrip memanggil `POST /api/corporate/robot/run` dengan
`{"leadIds":["osm:node/4248093447"]}` berulang, mencetak stage, status,
`validationStatus`, `lastError`, `prospectAdded`, dan jumlah `inProspect`.
Berhenti dengan exit 0 hanya bila job berakhir `done` dengan `publishedAt`
terisi; exit 2 = situs masih dijeda, 3 = sesi kedaluwarsa, 4 = belum masuk
Prospek (alasan gate dicetak).

Gate tidak boleh dilemahkan untuk mempercepat bukti: lead hanya masuk Prospek
setelah nama PIC, peran non-resepsionis, nomor PIC berbukti, e-mail PIC, dan
koordinat entitas valid.

## 5. Setelah lead masuk Prospek

```bash
ROBOT_COOKIE='<cookie>' node scripts/prove-lead.mjs --retry-telegram
```

Setara API: `POST /api/corporate/robot/telegram/retry`
`{"includeUncertain": true}`. Pesan yang masih tertahan gate akan tetap
`needs_review`; itu benar, bukan kegagalan.

Pantau di panel Robot AI: `finding/clarification/publish/done`,
`prospectSync.inProspect`, `outbox.sent`, `dailyD1Writes`, dan `dailyCpuMs`.
