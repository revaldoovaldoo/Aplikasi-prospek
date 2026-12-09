# Audit alur Corporate Engine dan Robot AI

Tanggal audit: 9 Desember 2026. Acuan: bagan tim (Finding, Klarifikasi &
Validasi, Publisher, AI Leader) dan deskripsi alur dari pemilik aplikasi.

## Ringkasan

Sebelas agen lama dibuat untuk satu pekerjaan, tetapi susunannya tidak sama
dengan bagan: Finding punya 3 agen (satu hanya penilai), Klarifikasi 5 agen,
Publish 3 agen (satu draft WhatsApp). Dua masalah nyata ditemukan: dua agen
Finding bisa mengerjakan entitas yang sama, dan tidak ada pemeriksaan bahwa
hasil Kurir Telegram sama dengan isi Prospek. Keduanya sudah diperbaiki.

## Temuan dan perbaikan

| # | Temuan | Dampak | Perbaikan |
| --- | --- | --- | --- |
| 1 | Finding berisi 3 agen; agen ketiga hanya menghitung skor | Jumlah agen tidak sesuai bagan | Penilai Kebutuhan menjadi tool kedua agen Finding. Tim Finding kini 2 agen. |
| 2 | Klarifikasi berisi 5 agen (OpenOSINT dan OpenSanctions terpisah) | Jumlah agen tidak sesuai bagan | Keduanya digabung menjadi agen **Screening & Gate**. OpenSanctions yang butuh kuota diganti daftar sanksi gratis (OFAC SDN/ALT + UN Consolidated). Tim Klarifikasi kini 4 agen. |
| 3 | Publish berisi 3 agen termasuk draft WhatsApp | Data yang terbit tidak selalu sama dengan Telegram | WhatsApp keluar dari tim Publish dan tidak diantrekan otomatis. Tim Publish kini 2 agen. |
| 4 | Dua lead dengan nama dan kota sama mendapat job masing-masing | Dua agen Finding mencari entitas yang sama; Prospek bisa berisi record ganda | `ensureJobs` memarkir job kedua di stage `duplicate` dengan alasan yang terlihat di panel. Antrean Finding menjadi satu kunci per entitas. |
| 5 | Tidak ada bukti bahwa agen Publish 1 dan 2 menerbitkan himpunan yang sama | Jumlah Telegram dan Prospek bisa berbeda tanpa terlihat | Audit sekarang menghitung `missingInProspect` dan `missingInTelegram`; status robot menampilkan `publishParity` dan memberi catatan bila tidak seimbang. Rekonsiliasi mengantrekan ulang lead yang lolos gate. |
| 6 | Baris Telegram tidak memuat status kunjungan | Laporan tidak sesuai format bagan | Baris ketujuh tetap: `Status : Need to call`. Pesan tetap tujuh baris, dengan jabatan PIC di baris kedua dan alamat entitas pada baris koordinat. |
| 7 | AI Leader hanya memakai Jenova | Bila kunci Jenova tidak ada, pertanyaan bebas tidak dijawab model | Ditambah cadangan gratis Gemini lalu Groq (`askLeaderModel`). |
| 8 | Teks panel menyebut 11 agen dan agen WhatsApp | Panel tidak cocok dengan tim sebenarnya | Teks panel dan catatan status diperbarui menjadi 8 agen. |

## Yang sengaja tidak diubah

- Gate Publish tetap ketat: nama PIC, peran bukan resepsionis, nomor PIC
  terbukti satu halaman dengan nama PIC, dan koordinat entitas. E-mail PIC
  diutamakan; bila sumber publik hanya punya e-mail perusahaan, alamat itu
  diterima dan diberi label "e-mail perusahaan". Hasil screening sanksi tetap
  disimpan pada lead dan record Prospek, tetapi tidak menahan pengiriman:
  pemilik memilih alur tanpa persetujuan.
- Tidak ada data pengguna yang dihapus. Job yang menjadi `duplicate` hanya
  diparkir; lead tetap ada di Corporate Engine.
- Screening sanksi tetap berjalan sebagai tool bawaan Worker: daftar OFAC
  SDN/ALT dan UN Consolidated diunduh langsung tanpa API key dan tanpa kuota.
  Lead berisiko tinggi tetap menunggu konfirmasi manusia; robot tidak
  menandainya `clear`.
- Satu lead per invokasi dan satu tahap per invokasi dipertahankan agar kuota
  subrequest Cloudflare tidak habis.

## Cara memeriksa hasilnya

1. Buka Robot AI. Panel menampilkan tiga kelompok: Finding 2 agen,
   Klarifikasi 4 agen, Publish 2 agen.
2. Setelah satu lead selesai, pesan Telegram berakhir dengan
   `Status : Need to call`.
3. Di panel, angka **sudah terbit** dan **terkirim** harus bertambah bersama.
   Bila berbeda, catatan kesamaan Publish muncul dan menyebut jumlahnya.
4. Lead yang mirip ganda tampil dengan status `duplicate` dan alasan
   "Nama dan kota yang sama sudah diantrekan pada lead lain".

## Batas yang masih ada

- Screening sanksi tidak butuh kunci. Bila ketiga sumber daftar tidak dapat
  diunduh, lead berstatus error dan ditahan sampai pemeriksaan berhasil atau
  ditinjau manual; statusnya tidak dipalsukan menjadi `clear`.
- Robot tidak membuat daftar perusahaan baru sendiri. Daftar berasal dari
  Corporate Engine (Overpass per kota dan kategori) dan tambahan manual. Ini
  disengaja agar pembacaan/penulisan D1 tetap di dalam kuota.
- `npm test` menguji format pesan, komposisi tim, gate, cache, dan outbox.
  Alur penuh (Exa, Telegram, D1 nyata) hanya bisa dibuktikan di situs yang
  hidup dengan `scripts/prove-lead.mjs`.
