import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Company, QuoteRecord, StoredFile } from "../types";
import {
  companyStatusOf,
  formatFileSize,
  formatIDR,
  formatShortDate,
  formatYears,
  quoteFiles,
  type CompanyStatus,
} from "../lib/data";
import { downloadUrl, pdfUrl } from "../lib/api";
import { isValidWhatsApp, normalizeWhatsApp, whatsappUrl } from "../lib/send";
import { coordinateReviewStatus, websiteHost } from "../lib/corporate";
import LocationMap, { googleMapsUrl } from "./LocationMap";
import StatusBadge from "./StatusBadge";
import PdfPrintDialog from "./PdfPrintDialog";
import {
  AlertIcon,
  CalendarIcon,
  CloseIcon,
  DocumentIcon,
  DownloadIcon,
  FileIcon,
  GlobeIcon,
  MailIcon,
  PencilIcon,
  PhoneIcon,
  PinIcon,
  PrinterIcon,
  TrashIcon,
  UploadIcon,
  UsersIcon,
} from "./icons";

type ShareNavigator = Navigator & {
  canShare?: (data: { files?: File[] }) => boolean;
  share?: (data: { files?: File[]; title?: string; text?: string }) => Promise<void>;
};

interface Props {
  company: Company | null;
  quote: QuoteRecord | null;
  onClose: () => void;
  onEdit: (company: Company) => void;
  onUploadQuote: (companyId: string) => void;
  onMarkLost: (company: Company) => void;
  onUploadPo: (quote: QuoteRecord) => void;
  onOpenBast: (quote: QuoteRecord) => void;
  onUploadSignedBast: (quote: QuoteRecord) => void;
  onDelete: (company: Company) => void;
  onDeleteQuoteFile: (company: Company, quote: QuoteRecord, file: StoredFile) => void;
  onCreateQuote: (companyId: string) => void;
  onMarkEmailSent?: (company: Company) => void;
}

function FileRow({
  label,
  file,
  onPrint,
  onDelete,
  onWhatsApp,
  whatsappAfter,
}: {
  label: string;
  file: StoredFile;
  onPrint: (file: StoredFile, label: string) => void;
  onDelete?: () => void;
  onWhatsApp?: () => void;
  whatsappAfter?: "print" | "trash";
}) {
  return (
    <div className="drawer-file">
      <a className="drawer-file-open" href={pdfUrl(file.id)} target="_blank" rel="noreferrer">
        <span className="drawer-file-icon">
          <FileIcon size={17} />
        </span>
        <span className="drawer-file-main">
          <strong>{label}</strong>
          <span>
            {file.name} · {formatFileSize(file.size)}
          </span>
        </span>
      </a>
      <div className="drawer-file-actions">
        <a
          className="drawer-file-action"
          href={downloadUrl(file.id)}
          download={file.name}
          aria-label={`Unduh ${label}`}
          title="Unduh PDF"
        >
          <DownloadIcon size={16} />
        </a>
        <button
          type="button"
          className="drawer-file-action"
          onClick={() => onPrint(file, label)}
          aria-label={`Cetak ${label}`}
          title="Cetak PDF"
        >
          <PrinterIcon size={16} />
        </button>
        {whatsappAfter === "print" && onWhatsApp ? (
          <button
            type="button"
            className="drawer-file-action"
            onClick={onWhatsApp}
            aria-label={`Kirim ${label} via WhatsApp`}
            title="Kirim via WhatsApp"
          >
            <img
              src="https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6b/WhatsApp.svg/3840px-WhatsApp.svg.png?utm_source=id.wikipedia.org&utm_campaign=index&utm_content=thumbnail"
              alt="WhatsApp"
              style={{ width: 16, height: 16, objectFit: "contain" }}
            />
          </button>
        ) : null}
        {onDelete ? (
          <button
            type="button"
            className="drawer-file-action drawer-file-delete"
            onClick={onDelete}
            aria-label={`Hapus ${label}`}
            title="Hapus PDF"
          >
            <TrashIcon size={16} />
          </button>
        ) : null}
        {whatsappAfter === "trash" && onWhatsApp ? (
          <button
            type="button"
            className="drawer-file-action"
            onClick={onWhatsApp}
            aria-label={`Kirim ${label} via WhatsApp`}
            title="Kirim via WhatsApp"
          >
            <img
              src="https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6b/WhatsApp.svg/3840px-WhatsApp.svg.png?utm_source=id.wikipedia.org&utm_campaign=index&utm_content=thumbnail"
              alt="WhatsApp"
              style={{ width: 16, height: 16, objectFit: "contain" }}
            />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default function CompanyDrawer({
  company,
  quote,
  onClose,
  onEdit,
  onUploadQuote,
  onMarkLost,
  onUploadPo,
  onOpenBast,
  onUploadSignedBast,
  onDelete,
  onDeleteQuoteFile,
  onCreateQuote,
  onMarkEmailSent,
}: Props) {
  const [printTarget, setPrintTarget] = useState<{ file: StoredFile; label: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [emailMenuOpen, setEmailMenuOpen] = useState(false);

  useEffect(() => {
    if (!company) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [company, onClose]);

  useEffect(() => {
    setPrintTarget(null);
    setEmailMenuOpen(false);
  }, [company?.id]);

  if (!company) return null;

  const status: CompanyStatus = companyStatusOf(company, quote);
  const mapLatitude = Number(company.latitude);
  const mapLongitude = Number(company.longitude);
  const hasMapCoordinate =
    Number.isFinite(mapLatitude) &&
    mapLatitude !== 0 &&
    Number.isFinite(mapLongitude) &&
    mapLongitude !== 0;
  const mapStatus = coordinateReviewStatus({ ...company, city: company.location });
  const mapsHref = hasMapCoordinate
    ? googleMapsUrl(mapLatitude, mapLongitude)
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        `${company.name}, ${company.location}`,
      )}`;

  const poStage =
    status === "po" || status === "bast-terkirim" || status === "bast-selesai";
  const quotePdfs = quote ? quoteFiles(quote) : [];
  const emailSubject =
    "Penawaran Solusi Layanan Internet, Infrastruktur Jaringan & Data Center - PT. Usaha Adi Sanggoro (ASNET)";
  const emailBody = `Yth. ${company.contactName || "Bapak/Ibu"} ,\n\nPerkenalkan, saya Pane dari PT. Usaha Adi Sanggoro (ASNET).  Melalui email ini, kami bermaksud memperkenalkan layanan infrastruktur IT dan konektivitas terpadu kami yang dirancang khusus untuk mendukung kelancaran operasional di lingkungan perusahaan, hotel, maupun institusi pendidikan Anda.\n\nSebagai mitra penyedia layanan internet (ISP), ASNET menghadirkan solusi menyeluruh mulai dari hulu ke hilir, meliputi:\n- Layanan Internet Bisnis Berkecepatan Tinggi: Koneksi stabil dan andal untuk menunjang produktivitas harian.\n- Pengadaan & Upgrade Perangkat Jaringan: Pembaruan dan optimalisasi perangkat pendukung internet agar jaringan internal di area Anda berjalan maksimal tanpa hambatan.\n- Pembangunan Server & Layanan Data Center: Fasilitas penyimpanan data dan server yang aman untuk menyimpan serta mengelola file-file penting instansi Anda secara terpusat.\nSebagai bentuk komitmen terhadap kualitas dan keamanan layanan, saat ini infrastruktur Data Center ASNET telah dipercaya dan digunakan secara resmi oleh Pemerintah Kota Bogor.\n\nUntuk memberikan gambaran yang lebih detail mengenai spesifikasi layanan dan profil perusahaan kami, saya telah melampirkan booklet penawaran pada email ini agar dapat Bapak/Ibu pelajari terlebih dahulu.\n\nApabila Bapak/Ibu memiliki pertanyaan lebih lanjut atau ingin menjadwalkan diskusi serta survei kebutuhan di lokasi, silakan hubungi saya secara langsung melalui WhatsApp di nomor +6285156590261 atau bisa langsung meng-klik link ini https://api.whatsapp.com/send?phone=6285156590261 untuk bisa langsung menguhubungi saya.\n\nTerima kasih atas waktu dan perhatian Bapak/Ibu. Besar harapan kami untuk dapat menjalin kerja sama dan mendukung transformasi digital di instansi Anda.\n\nThank You\nBest Regards\n\nPane`;
  // Satu URI mailto dipakai untuk aplikasi e-mail di HP dan untuk Zimbra.
  // Alamat penerima sengaja tidak di-encode agar tetap terbaca oleh aplikasi
  // e-mail HP. Subjek dan isi di-encode supaya tanda & dan baris baru utuh.
  const emailTo = (company.email || "").trim();
  const mailtoHref = `mailto:${emailTo}?subject=${encodeURIComponent(
    emailSubject,
  )}&body=${encodeURIComponent(emailBody)}`;
  // Zimbra membuka formulir tulis di akar situs. Subjek dan isi dibawa di dalam
  // parameter to sebagai mailto lengkap, karena Zimbra membacanya dari sana.
  const webmailHref = `https://mail.adisanggoro.net/?view=compose&to=${encodeURIComponent(
    mailtoHref,
  )}`;

  const sendPdfWhatsApp = async (file: StoredFile, label: string) => {
    const target = normalizeWhatsApp(company?.picPhone ?? "");
    if (!target || !isValidWhatsApp(company?.picPhone ?? "")) {
      setToast("Nomor PIC belum valid. Isi nomor HP/WhatsApp PIC terlebih dahulu.");
      window.setTimeout(() => setToast(null), 4000);
      return;
    }

    // Coba bagikan PDF langsung ke aplikasi (termasuk WhatsApp) lewat Web Share.
    // Ini satu-satunya cara browser membawa file PDF ke aplikasi lain.
    const nav = navigator as ShareNavigator;
    try {
      const response = await fetch(pdfUrl(file.id), { credentials: "same-origin" });
      if (response.ok) {
        const blob = await response.blob();
        const sharedFile = new File([blob], file.name || `${label}.pdf`, {
          type: "application/pdf",
        });
        if (
          typeof nav.canShare === "function" &&
          nav.canShare({ files: [sharedFile] }) &&
          typeof nav.share === "function"
        ) {
          await nav.share({
            files: [sharedFile],
            title: label,
            text: `Berikut ${label} untuk ${company?.name ?? ""}. Kontak WhatsApp: ${target}`,
          });
          setToast("PDF dibagikan. Pilih WhatsApp dan kontak PIC pada menu bagikan.");
          window.setTimeout(() => setToast(null), 4000);
          return;
        }
      }
    } catch (error) {
      if ((error as DOMException | undefined)?.name === "AbortError") {
        setToast("Pembagian PDF dibatalkan.");
        window.setTimeout(() => setToast(null), 4000);
        return;
      }
    }

    // Cadangan: buka chat WhatsApp ke nomor PIC dan unduh PDF untuk dilampirkan.
    const opened = window.open(
      whatsappUrl(company?.picPhone ?? "", `Berikut ${label} untuk ${company?.name ?? ""}.`),
      "_blank",
    );
    const anchor = document.createElement("a");
    anchor.href = downloadUrl(file.id);
    anchor.download = file.name;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setToast(
      opened
        ? `WhatsApp dibuka ke nomor ${target}. PDF sudah diunduh; lampirkan PDF tersebut pada chat PIC.`
        : `Popup diblokir. PDF sudah diunduh; buka chat WhatsApp ke nomor ${target} secara manual.`,
    );
    window.setTimeout(() => setToast(null), 4000);
  };

  return createPortal(
    <>
      <div className="overlay overlay-right" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <aside className="drawer" role="dialog" aria-modal="true" aria-label={company.name}>
        <div className="drawer-head">
          <span className="avatar avatar-lg">{company.name.slice(0, 1).toUpperCase()}</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Tutup">
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="drawer-title">
          <h2>{company.name}</h2>
          <a
            className="chip chip-location"
            href={mapsHref}
            target="_blank"
            rel="noreferrer"
            title={
              hasMapCoordinate
                ? "Buka titik koordinat perusahaan di Google Maps"
                : "Buka wilayah perusahaan di Google Maps"
            }
          >
            <PinIcon size={13} /> {company.location}
          </a>
        </div>

        <div className="drawer-body">
          <div className="info-grid">
            <div className="info-row">
              <MailIcon size={16} />
              <div>
                <span>Email</span>
                {company.email ? (
                  <a href={`mailto:${company.email}`}>{company.email}</a>
                ) : (
                  <strong className="muted">Belum diisi</strong>
                )}
              </div>
            </div>
            <div className="info-row">
              <UsersIcon size={16} />
              <div>
                <span>PIC</span>
                {company.contactName ? (
                  <>
                    <strong>{company.contactName}</strong>
                    {company.contactRole ? (
                      <span className="company-contact-role">{company.contactRole}</span>
                    ) : null}
                    {company.contactSource ? (
                      <span className="company-contact-source">{company.contactSource}</span>
                    ) : null}
                  </>
                ) : (
                  <strong className="muted">Belum diisi</strong>
                )}
              </div>
            </div>
            <div className="info-row">
              <GlobeIcon size={16} />
              <div>
                <span>Website</span>
                {company.website ? (
                  <a
                    href={company.website}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {websiteHost(company.website)}
                  </a>
                ) : (
                  <strong className="muted">Belum diisi</strong>
                )}
              </div>
            </div>
            <div className="info-row">
              <PhoneIcon size={16} />
              <div>
                <span>No. PIC</span>
                {company.picPhone ? (
                  <strong>{company.picPhone}</strong>
                ) : (
                  <strong className="muted">Belum diisi</strong>
                )}
              </div>
            </div>
            <div className="info-row">
              <CalendarIcon size={16} />
              <div>
                <span>Tanggal visit</span>
                <strong>{company.visitDate ? formatShortDate(company.visitDate) : "Belum visit"}</strong>
              </div>
            </div>

            <div className="info-row">
              <MailIcon size={16} />
              <div>
                <span>E-mail penawaran</span>
                {company.email ? (
                  <div className="email-send-row" style={{ position: "relative" }}>
                    <button
                      type="button"
                      className={company.emailSentAt ? "btn btn-mini btn-email-sent" : "btn btn-email-pending"}
                      title="Kirim e-mail (pilih HP atau Webmail)"
                      aria-label="Kirim e-mail"
                      aria-expanded={emailMenuOpen}
                      onClick={() => setEmailMenuOpen((v) => !v)}
                    >
                      <img
                        src={
                          company.emailSentAt
                            ? "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcRuzl1mSMYeqMeuqYUBXnPTEB9f9OONrtLKuuJT06Pkkrm8K6ixa-MalNE&s=10"
                            : "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQmlnTk0gZCnbyvoSa2bF_5A4aDVeKhZ6m41Xs5KE3k_VcD6OSDTMFN50A&s=10"
                        }
                        alt="Email"
                        className={company.emailSentAt ? "email-btn-logo" : "email-btn-logo email-btn-logo-lg"}
                      />
                    </button>
                    {emailMenuOpen ? (
                      <>
                        <div
                          onClick={() => setEmailMenuOpen(false)}
                          style={{ position: "fixed", inset: 0, zIndex: 9998 }}
                        />
                        <div
                          style={{
                            position: "absolute",
                            top: "100%",
                            left: 0,
                            marginTop: 4,
                            background: "#fff",
                            border: "1px solid #d1d5db",
                            borderRadius: 8,
                            boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
                            zIndex: 9999,
                            minWidth: 160,
                            overflow: "hidden",
                          }}
                        >
                          <a
                            href={mailtoHref}
                            className="email-menu-item"
                            onClick={() => {
                              onMarkEmailSent?.(company);
                              setEmailMenuOpen(false);
                            }}
                            style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", textDecoration: "none", color: "#1f2937", fontSize: 13 }}
                          >
                            <img
                              src="https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQmlnTk0gZCnbyvoSa2bF_5A4aDVeKhZ6m41Xs5KE3k_VcD6OSDTMFN50A&s=10"
                              alt=""
                              style={{ width: 16, height: 16, objectFit: "contain" }}
                            />
                            Email HP
                          </a>
                          <a
                            href={webmailHref}
                            target="_blank"
                            rel="noreferrer"
                            className="email-menu-item"
                            onClick={async () => {
                              onMarkEmailSent?.(company);
                              const clipText = emailBody;
                              try {
                                await navigator.clipboard.writeText(clipText);
                                setToast("Isi e-mail lengkap disalin. Tempel (paste) di kolom isi webmail.");
                              } catch {
                                setToast("Webmail terbuka. Salin manual jika kolom tidak terisi.");
                              }
                              window.setTimeout(() => setToast(null), 4000);
                              setEmailMenuOpen(false);
                            }}
                            style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", textDecoration: "none", color: "#1f2937", fontSize: 13, borderTop: "1px solid #e5e7eb" }}
                          >
                            <GlobeIcon size={14} />
                            Email Webmail
                          </a>
                        </div>
                      </>
                    ) : null}
                    {company.emailSentAt ? (
                      <span className="muted">
                        {formatShortDate(company.emailSentAt)} · Email terkirim
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <strong className="muted">Belum ada e-mail</strong>
                )}
              </div>
            </div>
          </div>

          <LocationMap
            latitude={company.latitude}
            longitude={company.longitude}
            address={company.coordinateAddress}
            city={company.location}
            source={company.coordinateSource}
          />

          {mapStatus !== "verified" ? (
            <div className="lead-validation-warn">
              Titik koordinat ini belum dikonfirmasi sebagai lokasi entitas. Hasil
              pencarian alamat bisa menunjuk jalan di sekitar sekolah/perusahaan.
              Buka <strong>Edit data perusahaan</strong> dan masukkan koordinat dari
              Google Maps sebelum titik ini dipakai untuk kunjungan atau publikasi.
            </div>
          ) : null}

          {company.validationStatus === "verified" ? (
            <div className="lead-validation-ok">
              <span className="lead-validation-dot" />
              Terverifikasi robot: website, e-mail PIC, telepon PIC, dan koordinat.
            </div>
          ) : null}

          {company.sourceLeadId && company.validationStatus !== "verified" ? (
            <div className="lead-validation-warn">
              Data disalin dari Robot AI, tetapi validasi website, e-mail PIC, telepon
              PIC, atau koordinat belum lengkap.
            </div>
          ) : null}

          <div className="drawer-section-head">
            <h3>Penawaran</h3>
            {quote || company.lostAt ? <StatusBadge status={status} /> : null}
          </div>

          {!quote ? (
            status === "tidak-jadi" ? (
              <div className="reason-box">
                <span className="reason-box-head">
                  <AlertIcon size={15} /> Alasan cancel
                </span>
                <p>{company.lostReason || "Tanpa alasan"}</p>
                {company.lostAt ? (
                  <span className="reason-box-date">
                    Dicatat {formatShortDate(company.lostAt)}
                  </span>
                ) : null}
              </div>
            ) : (
              <div className="quote-empty">
                <span className="quote-empty-icon">
                  <UploadIcon size={20} />
                </span>
                <div>
                  <strong>Belum ada PDF penawaran</strong>
                  <p>Unggah PDF yang sudah Anda kirim, atau tandai cancel bila perusahaan menolak.</p>
                </div>
                <div className="quote-actions quote-empty-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onCreateQuote(company.id)}
                  >
                    <FileIcon size={15} /> Buat penawaran
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => onUploadQuote(company.id)}
                  >
                    <UploadIcon size={15} /> Upload PDF
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-danger-outline"
                    onClick={() => onMarkLost(company)}
                  >
                    <AlertIcon size={15} /> Cancel
                  </button>
                </div>
              </div>
            )
          ) : (
            <div className="quote-card">
              <div className="quote-card-head">
                <div>
                  <span className="quote-card-label">Nomor penawaran</span>
                  <strong className="mono quote-card-number">{quote.number}</strong>
                </div>
                <span className="quote-card-date">{formatShortDate(quote.date)}</span>
              </div>

              <div className="quote-file-list">
                <div className="quote-file-list-head">
                  <span>Semua PDF penawaran</span>
                  <strong>{quotePdfs.length} file</strong>
                </div>
                {quotePdfs.map((saved, index) => (
                  <FileRow
                    key={saved.id}
                    label={
                      index === 0
                        ? "PDF penawaran terbaru"
                        : `PDF penawaran versi ${quotePdfs.length - index}`
                    }
                    file={saved}
                    onPrint={(file, label) => setPrintTarget({ file, label })}
                    onDelete={() => onDeleteQuoteFile(company, quote, saved)}
                    onWhatsApp={
                      index === 0 ? () => sendPdfWhatsApp(saved, "PDF penawaran terbaru") : undefined
                    }
                    whatsappAfter={index === 0 ? "trash" : undefined}
                  />
                ))}
              </div>

              <div className="quote-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onCreateQuote(company.id)}
                >
                  <FileIcon size={15} /> Buat ulang PDF penawaran
                </button>
                {status !== "tidak-jadi" ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => onUploadQuote(company.id)}
                  >
                    <UploadIcon size={15} /> Perbarui PDF penawaran
                  </button>
                ) : null}
              </div>

              {status === "tidak-jadi" ? (
                <div className="reason-box">
                  <span className="reason-box-head">
                    <AlertIcon size={15} /> Alasan cancel
                  </span>
                  <p>{quote.lostReason || "Tanpa alasan"}</p>
                  {quote.lostAt ? (
                    <span className="reason-box-date">
                      Dicatat {formatShortDate(quote.lostAt)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {poStage && quote.poFile ? (
                <div className="po-box">
                  <span className="po-box-head">
                    <FileIcon size={15} /> PO dari Perusahaan
                  </span>
                  <FileRow
                    label="PDF PO"
                    file={quote.poFile}
                    onPrint={(file, label) => setPrintTarget({ file, label })}
                  />
                  {quote.poAmount > 0 ? (
                    <div className="po-values">
                      <div className="po-value-row">
                        <span>Besaran PO</span>
                        <strong>{formatIDR(quote.poAmount)}</strong>
                      </div>
                      <div className="po-value-row">
                        <span>PPN 11%</span>
                        <strong>{formatIDR(quote.poPpn)}</strong>
                      </div>
                      <div className="po-value-row">
                        <span>Total termasuk PPN</span>
                        <strong>{formatIDR(quote.poAmount + quote.poPpn)}</strong>
                      </div>
                      <div className="po-value-row">
                        <span>Lama kontrak</span>
                        <strong>{formatYears(quote.poYears)}</strong>
                      </div>
                      <div className="po-value-row po-value-commission">
                        <span>Komisi 10%</span>
                        <strong>{formatIDR(quote.poCommission)}</strong>
                      </div>
                    </div>
                  ) : (
                    <span className="reason-box-date">Nilai PO belum diisi.</span>
                  )}
                  {quote.poAt ? (
                    <span className="reason-box-date">Diterima {formatShortDate(quote.poAt)}</span>
                  ) : null}
                  <div className="quote-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => onUploadPo(quote)}
                    >
                      <PencilIcon size={15} />
                      {quote.poAmount > 0 ? " Perbarui data PO" : " Lengkapi nilai PO"}
                    </button>
                  </div>
                </div>
              ) : null}

              {poStage && quote.poFile ? (
                <div className="bast-box">
                  <span className="bast-box-head">
                    <DocumentIcon size={15} /> BAST
                  </span>
                  {quote.bastFile ? (
                    <FileRow
                      label="PDF BAST"
                      file={quote.bastFile}
                      onPrint={(file, label) => setPrintTarget({ file, label })}
                      onWhatsApp={() => sendPdfWhatsApp(quote.bastFile!, "PDF BAST")}
                      whatsappAfter="print"
                    />
                  ) : (
                    <p className="bast-empty-copy">
                      Buat berita acara serah terima setelah PO diterima.
                    </p>
                  )}
                  <div className="quote-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => onOpenBast(quote)}
                    >
                      <DocumentIcon size={15} />
                      {quote.bastFile ? " Perbarui BAST" : " Buat BAST"}
                    </button>
                  </div>

                  {quote.bastFile ? (
                    <div className="bast-company">
                      <span className="bast-company-head">
                        <UploadIcon size={14} /> BAST dari Perusahaan
                      </span>
                      {quote.bastSignedFile ? (
                        <>
                          <FileRow
                            label="PDF BAST bertanda tangan"
                            file={quote.bastSignedFile}
                            onPrint={(file, label) => setPrintTarget({ file, label })}
                          />
                          {quote.bastSignedAt ? (
                            <span className="bast-company-date">
                              Diterima {formatShortDate(quote.bastSignedAt)}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <p className="bast-empty-copy">
                          Unggah PDF BAST yang sudah ditandatangani pengguna layanan.
                        </p>
                      )}
                      <div className="quote-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => onUploadSignedBast(quote)}
                        >
                          <UploadIcon size={15} /> BAST dari Perusahaan
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="quote-actions">
                {status === "penawaran" ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onUploadPo(quote)}
                  >
                    <UploadIcon size={15} /> Upload PO
                  </button>
                ) : null}
                {status === "penawaran" ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-danger-outline"
                    onClick={() => onMarkLost(company)}
                  >
                    <AlertIcon size={15} /> Cancel
                  </button>
                ) : null}

              </div>
            </div>
          )}

          <div className="drawer-actions">
            <button type="button" className="btn btn-secondary" onClick={() => onEdit(company)}>
              <PencilIcon size={15} /> Edit data perusahaan
            </button>
          </div>
        </div>

        <div className="drawer-foot">
          <button type="button" className="btn btn-ghost btn-danger-text" onClick={() => onDelete(company)}>
            <TrashIcon size={15} /> Hapus perusahaan
          </button>
        </div>
        </aside>
      </div>
      {toast ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            bottom: 20,
            left: "50%",
            transform: "translateX(-50%)",
            background: "#1f2937",
            color: "#fff",
            padding: "10px 14px",
            borderRadius: 8,
            fontSize: 13,
            zIndex: 10000,
            boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
          }}
        >
          {toast}
        </div>
      ) : null}
      <PdfPrintDialog
        open={Boolean(printTarget)}
        file={printTarget?.file ?? null}
        label={printTarget?.label ?? "PDF"}
        onClose={() => setPrintTarget(null)}
      />
    </>,
    document.body,
  );
}
