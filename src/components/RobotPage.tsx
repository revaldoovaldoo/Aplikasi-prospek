import { useEffect, useState } from "react";
import type { Company } from "../types";
import {
  categoryLabel,
  findCompanyForLead,
  screeningBadgeView,
  screeningHoldMessage,
  screeningReviewRequired,
  screeningState,
  type CorporateLead,
  type CorporateRelabelPlan,
  type CorporateRobotJob,
  type CorporateRobotStatus,
} from "../lib/corporate";
import {
  chatWithLeader,
  detectCorporateRobotTelegram,
  fetchCorporateRobot,
  relabelCorporateRegions,
  retryCorporateRobotTelegram,
  reviewCorporateScreening,
  saveCorporateRobotSettings,
  searchCorporateLead,
  testCorporateRobotTelegram,
} from "../lib/api";
import CorporateLeadDialog from "./CorporateLeadDialog";
import { CheckIcon, SearchIcon, SparkIcon } from "./icons";

function robotTime(value: string | undefined): string {
  if (!value) return "belum pernah";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function robotStageLabel(stage: string): string {
  if (stage === "finding") return "Mencari kebutuhan";
  if (stage === "clarification") return "Klarifikasi kontak";
  if (stage === "publish") return "Siap diterbitkan";
  if (stage === "publish_telegram") return "Siap kirim Telegram";
  if (stage === "publish_prospect") return "Siap masuk Prospek";
  if (stage === "done") return "Terbit";
  return "Menunggu";
}

function robotContactLabel(job: CorporateRobotJob): string {
  if (job.status === "screening_review") {
    const state = screeningState(job.lead);
    if (state === "error") return "Screening error";
    if (state === "disabled") return "Screening nonaktif";
    if (state === "unchecked") return "Screening belum diperiksa";
    return "Review sanksi";
  }
  if (job.contactStatus === "verified") return "Terverifikasi publik";
  if (job.contactStatus === "partial") return "Perlu dicek";
  if (job.contactStatus === "missing") return "Belum ada kontak";
  return robotStageLabel(job.stage);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Terjadi kesalahan.";
}

function RobotJobRow({
  job,
  onOpenLead,
  screeningConfigured,
}: {
  job: CorporateRobotJob;
  onOpenLead: (lead: CorporateLead, evidence?: string[]) => void;
  screeningConfigured: boolean;
}) {
  const lead = job.lead;
  const screening = screeningBadgeView(lead, screeningConfigured);
  return (
    <button
      type="button"
      className="robot-job"
      onClick={() => onOpenLead(lead, job.needEvidence)}
      title={job.lastError || "Buka detail lead dan jejak agen"}
    >
      <span
        className={`robot-score ${
          job.needScore >= 58 ? "high" : job.needScore >= 42 ? "mid" : "low"
        }`}
      >
        {job.needScore}
      </span>
      <span className="robot-job-main">
        <strong>{lead.name}</strong>
        <small>
          {categoryLabel(lead.category)} · {lead.area ? `${lead.area}, ` : ""}
          {lead.city} · {robotStageLabel(job.stage)}
        </small>
      </span>
      <span className="robot-job-contact">
        {lead.contactName || lead.email || "Kontak belum ada"}
      </span>
      <span className={`robot-pill ${job.contactStatus}`}>
        {robotContactLabel(job)}
      </span>
      <span className={`robot-screening ${screening.tone}`}>
        {screening.label}
      </span>
    </button>
  );
}

interface RobotPanelProps {
  companies: Company[];
  status: CorporateRobotStatus | null;
  loading: boolean;
  busy: string;
  error: string;
  notice: string;
  chatId: string;
  onChatIdChange: (value: string) => void;
  onSaveChatId: () => void;
  onDetectChatId: () => void;
  onTestTelegram: () => void;
  onRetryTelegram: () => void;
  onOpenLead: (lead: CorporateLead, evidence?: string[]) => void;
  relabel: CorporateRelabelPlan | null;
  relabelBusy: string;
  onAuditRelabel: () => void;
  onApplyRelabel: () => void;
}

function RobotPanel({
  companies,
  status,
  loading,
  busy,
  error,
  notice,
  chatId,
  onChatIdChange,
  onSaveChatId,
  onDetectChatId,
  onTestTelegram,
  onRetryTelegram,
  onOpenLead,
  relabel,
  relabelBusy,
  onAuditRelabel,
  onApplyRelabel,
}: RobotPanelProps) {
  const stats = status?.stats;
  const findingDiscovery = status?.findingDiscovery ?? null;
  const findingRecent = status?.findingRecent ?? [];
  const allJobs = status?.jobs ?? [];
  // Lead yang sudah masuk Prospek tidak perlu memenuhi daftar pekerjaan robot.
  const jobs = allJobs.filter((job) => !findCompanyForLead(job.lead, companies));
  const hiddenJobCount = allJobs.length - jobs.length;
  const jobTeams = [
    {
      key: "finding",
      label: "Finding",
      empty: "Belum ada perusahaan yang sedang diproses Finding.",
      jobs: jobs.filter((job) => job.stage === "finding"),
    },
    {
      key: "clarification",
      label: "Klarifikasi",
      empty: "Belum ada perusahaan yang sedang diproses Klarifikasi.",
      jobs: jobs.filter(
        (job) => job.stage === "clarification" || job.stage === "paused",
      ),
    },
    {
      key: "publish",
      label: "Publish",
      empty: "Belum ada perusahaan yang sedang diproses Publish.",
      jobs: jobs.filter(
        (job) =>
          job.stage === "publish" ||
          job.stage === "publish_telegram" ||
          job.stage === "publish_prospect",
      ),
    },
  ];
  const enabled = Boolean(status?.enabled);
  const activeCount =
    stats?.active ??
    (stats?.finding ?? 0) + (stats?.clarification ?? 0) + (stats?.publish ?? 0);

  return (
    <section className={`panel robot-panel ${enabled ? "robot-on" : ""}`}>
      <div className="robot-head">
        <div className="robot-title">
          <span className="robot-orbit">
            <SparkIcon size={19} />
          </span>
          <div>
            <p className="eyebrow">Autopilot Corporate</p>
            <h2>
              Robot 24/7{" "}
              <span className={`robot-live ${enabled ? "on" : ""}`}>
                {enabled ? "AKTIF" : "DIJEDA"}
              </span>
            </h2>
            <p>
              Finding → Klarifikasi → Validasi → Publish. Robot berjalan sendiri
              setiap 1 menit tanpa perlu membuka halaman atau menekan tombol.
            </p>
          </div>
        </div>
        <div className="robot-actions robot-actions-auto">
          <span className="robot-auto-badge">
            <CheckIcon size={14} /> Otomatis 24/7
          </span>
        </div>
      </div>


      <div className="robot-relabel">
        <div className="robot-results-head">
          <h3>Label wilayah</h3>
          <span className="stat-note">
            Memakai koordinat dan alamat tersimpan; tidak menarik ulang OSM.
          </span>
        </div>
        <div className="robot-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onAuditRelabel}
            disabled={relabelBusy !== ""}
          >
            {relabelBusy === "audit" ? "Mengaudit…" : "Audit relabel"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onApplyRelabel}
            disabled={relabelBusy !== "" || !relabel || relabel.changed === 0}
            title={
              relabel
                ? `${relabel.changed} lead akan dipindah wilayah`
                : "Jalankan Audit relabel lebih dulu"
            }
          >
            {relabelBusy === "apply" ? "Menerapkan…" : "Terapkan relabel"}
          </button>
        </div>
        {relabel ? (
          <div className="robot-relabel-body">
            <p className="stat-note">
              {relabel.total} lead diperiksa · {relabel.changed} pindah ·{" "}
              {relabel.unchanged} tetap · {relabel.violations.length} titik perlu dicek
              {relabel.apply ? ` · ${relabel.applied} diterapkan` : ""}
            </p>
            {relabel.moves.length === 0 ? (
              <p className="stat-note">
                Semua label wilayah sudah cocok dengan koordinat dan alamat lead.
              </p>
            ) : (
              <ul className="robot-relabel-list">
                {relabel.moves.slice(0, 50).map((move) => (
                  <li key={move.id}>
                    <strong>{move.name}</strong>
                    <span className="robot-relabel-route">
                      {move.from} → {move.to}
                    </span>
                    <span className="stat-note">{move.reason}</span>
                  </li>
                ))}
              </ul>
            )}
            {relabel.moves.length > 50 ? (
              <p className="stat-note">
                Menampilkan 50 dari {relabel.moves.length} perpindahan.
              </p>
            ) : null}
            {relabel.violations.length > 0 ? (
              <div className="robot-relabel-violations">
                <strong>Titik di luar semua wilayah (tidak dipindah):</strong>
                <ul>
                  {relabel.violations.slice(0, 20).map((item) => (
                    <li key={item.id}>
                      {item.name} · {item.city} · {item.latitude}, {item.longitude}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="robot-results-head">
        <h3>Progress per tim</h3>
        <span className="robot-auto-publish">
          <CheckIcon size={14} /> Finding → Klarifikasi → Publish
        </span>
      </div>
      <div className="robot-stages robot-team-progress">
        <div className="robot-stage">
          <span className="robot-stage-index">1</span>
          <div>
            <strong>Finding · 3 agen</strong>
            <span>
              {stats?.searches ?? 0} pencarian Corporate Engine ·{" "}
              {stats?.finding ?? 0} sedang diproses.
            </span>
          </div>
          <b>{stats?.searches ?? 0}</b>
        </div>
        <div className="robot-stage">
          <span className="robot-stage-index">2</span>
          <div>
            <strong>Klarifikasi · 4 agen</strong>
            <span>
              Scout, Contact Finder, Verifier, OpenOSINT ·{" "}
              {stats?.clarification ?? 0} sedang diklarifikasi.
            </span>
          </div>
          <b>{stats?.clarification ?? 0}</b>
        </div>
        <div className="robot-stage">
          <span className="robot-stage-index">3</span>
          <div>
            <strong>Publish · Telegram</strong>
            <span>
              Kurir Telegram · {stats?.notified ?? 0} terkirim ·{" "}
              {stats?.publishTelegram ?? 0} antre.
            </span>
          </div>
          <b>{stats?.notified ?? 0}</b>
        </div>
        <div className="robot-stage">
          <span className="robot-stage-index">4</span>
          <div>
            <strong>Publish · Prospek</strong>
            <span>
              Penulis Prospek · {stats?.published ?? 0} masuk ·{" "}
              {stats?.publishProspect ?? 0} antre.
            </span>
          </div>
          <b>{stats?.published ?? 0}</b>
        </div>
      </div>

      <p className="robot-queue-summary">
        <strong>{stats?.total ?? 0}</strong> lead total ·{" "}
        <strong>{activeCount}</strong> masih diproses ·{" "}
        <strong>{stats?.paused ?? 0}</strong> perlu perhatian ·{" "}
        <strong>{stats?.published ?? 0}</strong> sudah terbit
      </p>

      {status?.agents ? (
        <div className="robot-agent-structure">
          {([
            ["finding", "Finding"],
            ["clarification", "Klarifikasi"],
            ["publish", "Publish"],
          ] as const).map(([key, label]) => (
            <div className="robot-agent-group" key={key}>
              <div className="robot-agent-title">
                <strong>{label}</strong>
                <span>{status.agents[key].length} agen</span>
              </div>
              <div className="robot-agent-list">
                {status.agents[key].map((agent) => (
                  <span
                    key={agent.id}
                    className={`robot-agent ${agent.active ? "on" : "off"}`}
                    title={`${agent.role} · ${agent.provider}`}
                  >
                    <b>{agent.name}</b>
                    <small>{agent.draft ? "Draft · " : ""}{agent.provider}</small>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {!status?.exaConfigured ? (
        <p className="robot-note">
          Exa belum aktif atau kuotanya habis. Robot tetap berjalan dengan
          sumber gratis: Serper, Tavily, Firecrawl, dan OpenStreetMap. Isi{" "}
          <code>SERPER_API_KEY</code>, <code>TAVILY_API_KEY</code>, atau{" "}
          <code>FIRECRAWL_API_KEY</code> di Secrets untuk menambah kuota.
        </p>
      ) : null}

      <div className="robot-meta">
        <span
          className={`robot-chip ${
            status?.exaConfigured && !status.exaQuotaBlocked ? "ok" : "warn"
          }`}
          title={
            status?.exaQuotaBlocked
              ? "Exa menolak karena kuota habis. Robot memakai sumber gratis."
              : "Pencarian lintas web Exa"
          }
        >
          <SearchIcon size={13} /> Exa{" "}
          {status?.exaQuotaBlocked
            ? "kuota habis"
            : status?.exaConfigured
              ? "aktif"
              : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.serper ? "ok" : "warn"}`}
          title="Sumber gratis 1: Google lewat Serper"
        >
          <SearchIcon size={13} /> Serper{" "}
          {status?.freeSources?.serper ? "aktif" : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.tavily ? "ok" : "warn"}`}
          title="Sumber gratis 2: Tavily (1.000 pencarian/bulan)"
        >
          <SearchIcon size={13} /> Tavily{" "}
          {status?.freeSources?.tavily ? "aktif" : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.firecrawl ? "ok" : "warn"}`}
          title="Sumber gratis 3: Firecrawl untuk pencarian dan baca halaman"
        >
          <SearchIcon size={13} /> Firecrawl{" "}
          {status?.freeSources?.firecrawl
            ? status.freeSources.firecrawlKeySet
              ? "aktif"
              : "aktif (tanpa kunci)"
            : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.maps ? "ok" : "warn"}`}
          title="Nomor kantor dan koordinat dari Google Maps lewat Serper"
        >
          Google Maps {status?.freeSources?.maps ? "aktif" : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.sini ? "ok" : "warn"}`}
          title="sini.id (data AHU) untuk nomor dan website perusahaan lewat Serper"
        >
          sini.id {status?.freeSources?.sini ? "aktif" : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${status?.freeSources?.deepContact ? "ok" : "warn"}`}
          title="Website dibaca lebih dalam (Firecrawl) lalu AI mengambil nama dan nomor PIC"
        >
          Halaman kontak {status?.freeSources?.deepContact ? "aktif" : "belum aktif"}
        </span>
        <span className={`robot-chip ${status?.freeSources?.osm ? "ok" : "warn"}`}>
          OpenStreetMap {status?.freeSources?.osm ? "aktif" : "belum aktif"}
        </span>
        <span className="robot-chip">
          Pencarian gratis hari ini: {status?.freeSources?.used ?? 0}/
          {status?.freeSources?.cap ?? 720}
        </span>
        <span
          className="robot-chip"
          title="Exa dibatasi 40 pencarian per hari agar kredit gratis tidak habis"
        >
          Jatah Exa hari ini: {status?.exaBudget?.used ?? 0}/
          {status?.exaBudget?.cap ?? 40}
        </span>
        <span className={`robot-chip ${status?.openosintConfigured ? "ok" : "warn"}`}>
          <SearchIcon size={13} /> OpenOSINT{" "}
          {status?.openosintConfigured ? "aktif" : "belum aktif"}
        </span>
        <span
          className={`robot-chip ${
            status?.screeningConfigured ? "ok" : "warn"
          }`}
        >
          <SearchIcon size={13} /> Sanksi global{" "}
          {status?.screeningConfigured
            ? `aktif · ${status.screeningStats?.pendingReview ?? 0} review`
            : "dimatikan"}
        </span>
        <span className={`robot-chip ${status?.telegramConfigured ? "ok" : "warn"}`}>
          <SparkIcon size={13} /> Telegram{" "}
          {status?.telegramConfigured ? "aktif" : "belum aktif"}
        </span>
        <span className={`robot-chip ${status?.whatsappConfigured ? "ok" : "warn"}`}>
          <SparkIcon size={13} /> WhatsApp{" "}
          {status?.whatsappConfigured ? "aktif" : "belum aktif"}
        </span>
        <span className="robot-chip">
          Auto Prospek {status?.autoPublish ? "aktif" : "nonaktif"}
        </span>
        <span className={`robot-chip ${status?.cronConfigured ? "ok" : "warn"}`}>
          Scheduler {status?.cronConfigured ? "siap" : "belum aktif"}
        </span>
        {status?.screeningConfigured && status.screeningStats ? (
          <span className="robot-screening-summary">
            Screening: clear {status.screeningStats.clear} · review{" "}
            {status.screeningStats.review} · error {status.screeningStats.error} ·
            belum aktif {status.screeningStats.disabled} · belum diperiksa{" "}
            {status.screeningStats.unchecked}
          </span>
        ) : null}
        <span className="robot-chip">
          Terakhir: {loading ? "memuat…" : robotTime(status?.lastRunAt)}
        </span>
        <span className="robot-chip">
          Terbit: {stats?.published ?? 0} · Telegram: {stats?.notified ?? 0}
        </span>
      </div>

      {notice ? (
        <div className="robot-banner" role="status">
          <CheckIcon size={15} /> {notice}
        </div>
      ) : null}
      {error ? (
        <div className="robot-banner robot-banner-error" role="alert">
          {error}
        </div>
      ) : null}
      {(status?.outbox?.attention ?? 0) > 0 ? (
        <div className="robot-banner robot-banner-warning" role="status">
          <span>
            Telegram: {status?.outbox?.failed ?? 0} gagal,{" "}
            {status?.outbox?.uncertain ?? 0} tidak pasti,{" "}
            {status?.outbox?.needsReview ?? 0} perlu dicek.{" "}
            Pesan gagal dicoba ulang otomatis. Pesan tidak pasti tidak dikirim
            ulang otomatis agar tidak dobel; pesan yang aman dapat dikirim ulang
            manual.
          </span>
          {(status?.outbox?.retryable ?? 0) > 0 ? (
            <button
              type="button"
              className="link-btn"
              onClick={onRetryTelegram}
              disabled={busy === "telegram"}
            >
              {busy === "telegram" ? "Mengirim…" : "Kirim ulang"}
            </button>
          ) : null}
        </div>
      ) : null}

      {!status?.telegramConfigured ? (
        <div className="robot-setup">
          <div>
            <strong>Notifikasi Telegram</strong>
            <p>
              Target: {status?.telegramTarget || "+6285156590261"}.{" "}
              {status?.telegramTokenSet
                ? "Token bot sudah terpasang. Kirim /start ke bot Anda, lalu deteksi chat ID."
                : "Token bot belum terpasang. Tanpa token, robot tetap menerbitkan lead ke aplikasi."}
            </p>
            <ol className="robot-steps">
              <li>Buka <strong>@BotFather</strong> di Telegram, kirim <code>/newbot</code>, lalu salin token bot.</li>
              <li>Simpan token itu di <strong>Sites → Secrets</strong> sebagai <code>TELEGRAM_BOT_TOKEN</code>.</li>
              <li>Buka bot baru Anda, tekan <strong>Start</strong> atau kirim <code>/start</code>, lalu tekan <strong>Deteksi chat ID</strong>.</li>
            </ol>
          </div>
          <div className="robot-setup-row">
            <input
              className="robot-chat-input"
              value={chatId}
              onChange={(event) => onChatIdChange(event.target.value)}
              placeholder="Chat ID Telegram"
              aria-label="Chat ID Telegram"
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onSaveChatId}
              disabled={!chatId.trim() || busy === "telegram"}
            >
              Simpan
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onDetectChatId}
              disabled={busy === "telegram" || !status?.telegramTokenSet}
            >
              {busy === "telegram" ? "Memeriksa…" : "Deteksi chat ID"}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onTestTelegram}
              disabled={busy === "telegram" || !status?.telegramChatIdSet}
            >
              {busy === "telegram" ? "Mengirim…" : "Tes"}
            </button>
          </div>
        </div>
      ) : (
        <div className="robot-setup robot-setup-ok">
          <CheckIcon size={15} />
          <span>
            Telegram aktif. Chat ID sudah tersimpan.{" "}
            <button
              type="button"
              className="link-btn"
              onClick={onTestTelegram}
              disabled={busy === "telegram"}
            >
              {busy === "telegram" ? "Mengirim…" : "Kirim tes"}
            </button>
            {" · "}
            <button
              type="button"
              className="link-btn"
              onClick={onDetectChatId}
              disabled={busy === "telegram" || !status.telegramTokenSet}
            >
              {busy === "telegram" ? "Memeriksa…" : "Deteksi ulang"}
            </button>
          </span>
        </div>
      )}

      {!status?.whatsappConfigured ? (
        <div className="robot-note">
          Agen WhatsApp belum aktif. Isi <code>WHATSAPP_ACCESS_TOKEN</code>,{" "}
          <code>WHATSAPP_PHONE_NUMBER_ID</code>, <code>WHATSAPP_OUTREACH_TEMPLATE</code>,{" "}
          <code>WHATSAPP_OUTREACH_LANGUAGE=id</code>, dan{" "}
          <code>WHATSAPP_OUTREACH_ENABLED=true</code> di Sites → Secrets. Template
          harus disetujui Meta dengan body <code>{"{{1}}"}</code> nama PIC dan{" "}
          <code>{"{{2}}"}</code> nama perusahaan/sekolah/hotel.
        </div>
      ) : null}

      <div className="robot-setup robot-setup-ok">
        <CheckIcon size={15} />
        <span>
          Scheduler 24/7 aktif melalui cron Cloudflare. Robot berjalan setiap 1
          menit tanpa membuka halaman ini. Tidak ada tombol jeda atau jalankan manual.
        </span>
      </div>

      <div className="robot-results-head">
        <h3>Pekerjaan robot</h3>
        <span className="robot-auto-publish">
          <CheckIcon size={14} /> Nama perusahaan/sekolah/hotel per tim
        </span>
      </div>

      {jobs.length === 0 ? (
        <div className="robot-empty">
          <SparkIcon size={16} />
          <span>
            {hiddenJobCount > 0
              ? "Semua lead di daftar ini sudah masuk Prospek. Robot tetap memproses antrean berikutnya secara otomatis."
              : "Robot akan memproses antrean otomatis pada jadwal berikutnya. Tidak perlu menekan tombol apa pun."}
          </span>
        </div>
      ) : null}

      <div className="robot-job-teams">
        {jobTeams.map((team) => (
          <section className={`robot-job-team robot-job-team-${team.key}`} key={team.key}>
            <div className="robot-job-team-head">
              <h4>{team.label}</h4>
              <span>
                {team.key === "finding" && findingRecent.length > 0
                  ? `${team.jobs.length} aktif · ${findingRecent.length} hasil terbaru`
                  : `${team.jobs.length} nama`}
              </span>
            </div>
            {team.key === "finding" ? (
              <div className="robot-finding-activity">
                <div className="robot-finding-activity-head">
                  <strong>Aktivitas terakhir</strong>
                  <span>
                    Robot {robotTime(status?.lastRunAt)}
                    {status?.lastRun
                      ? ` · ${status.lastRun.checked} diperiksa, ${status.lastRun.found} ditemukan`
                      : ""}
                  </span>
                </div>
                <p className="robot-finding-discovery">
                  Pencarian entitas baru {robotTime(findingDiscovery?.at)}
                  {findingDiscovery?.query ? `: ${findingDiscovery.query}` : "."}
                  {findingDiscovery?.added !== null && findingDiscovery?.added !== undefined
                    ? ` · ${findingDiscovery.added} hasil baru`
                    : ""}
                  {findingDiscovery?.checked !== null && findingDiscovery?.checked !== undefined
                    ? ` dari ${findingDiscovery.checked} kandidat cocok`
                    : ""}
                  {findingDiscovery?.error ? ` · ${findingDiscovery.error}` : ""}
                </p>
                {findingRecent.length > 0 ? (
                  <div className="robot-finding-results">
                    <span className="robot-finding-results-title">
                      Hasil pencarian terbaru
                    </span>
                    {findingRecent.map((job) => (
                      <button
                        type="button"
                        className="robot-finding-result"
                        key={job.lead.id}
                        onClick={() => onOpenLead(job.lead, job.needEvidence)}
                        title={job.lastError || "Buka detail lead"}
                      >
                        <span>
                          <strong>{job.lead.name}</strong>
                          <small>
                            {categoryLabel(job.lead.category)} · {job.lead.city}
                          </small>
                        </span>
                        <span className="robot-finding-result-meta">
                          {robotStageLabel(job.stage)} · {robotTime(job.updatedAt)}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="robot-job-team-empty">
                    Belum ada hasil pencarian entitas baru.
                  </p>
                )}
              </div>
            ) : null}
            {team.jobs.length === 0 ? (
              <p className="robot-job-team-empty">{team.empty}</p>
            ) : (
              <div className="robot-jobs robot-jobs-team">
                {team.jobs.map((job) => (
                  <RobotJobRow
                    key={job.lead.id}
                    job={job}
                    screeningConfigured={Boolean(status?.screeningConfigured)}
                    onOpenLead={onOpenLead}
                  />
                ))}
              </div>
            )}
          </section>
        ))}
      </div>

      {status?.publishParity && !status.publishParity.inSync ? (
        <p className="robot-note">
          Publish belum seimbang: {status.publishParity.missingInProspect} lead sudah
          dikirim ke Telegram tetapi belum ada di Prospek, dan{" "}
          {status.publishParity.missingInTelegram} record Prospek belum punya pesan
          Telegram. Robot mengantrekan ulang lead yang lolos gate secara otomatis.
        </p>
      ) : null}

      <p className="robot-note">
        Struktur 9 agen: 3 Finding (Profil Entitas memakai website publik gratis,
        Sinyal Publik memakai Exa Search, Pencari Entitas Baru memakai OpenStreetMap)
        berbagi satu antrean, jadi satu entitas tidak dicari dua kali; 4 Klarifikasi &amp; Validasi (Scout, Contact Finder,
        Verifier, Screening &amp; Gate) saling memeriksa nama PIC, nomor PIC, e-mail
        PIC, website, dan koordinat; 2 Publish bekerja dengan gate yang sama —
        Kurir Telegram mengirim laporan tujuh baris berstatus Need to call, Penulis
        Prospek menulis lead yang sama ke daftar Prospek. E-mail atau website yang
        kosong memakai placeholder; koordinat selalu diisi dari titik entitas, bila
        belum ditemukan dipakai pusat wilayah lead. Lead baru masuk Prospek jika nama
        PIC, nomor PIC, e-mail PIC, dan koordinat cocok dengan sumber publik. Robot
        tidak mengakses CCTV, kamera, akun sosial media pribadi, atau area berlogin.
      </p>
    </section>
  );
}

interface Props {
  companies: Company[];
  onVisitLead: (lead: CorporateLead, manual?: boolean) => string | null;
  onOpenCompany: (id: string) => void;
  onOpenProfile: () => void;
}

export default function RobotPage({
  companies,
  onVisitLead,
  onOpenCompany,
  onOpenProfile,
}: Props) {
  const [status, setStatus] = useState<CorporateRobotStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [chatMessages, setChatMessages] = useState<{ role: "user" | "leader"; text: string }[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatId, setChatId] = useState("");
  const [selected, setSelected] = useState<CorporateLead | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<string[]>([]);
  const [leadSearching, setLeadSearching] = useState(false);
  const [leadError, setLeadError] = useState("");
  const [screeningBusy, setScreeningBusy] = useState(false);
  const [relabel, setRelabel] = useState<CorporateRelabelPlan | null>(null);
  const [relabelBusy, setRelabelBusy] = useState("");

  async function sendLeaderChat() {
    const message = chatInput.trim();
    if (!message || chatBusy) return;
    setChatMessages((prev) => [...prev, { role: "user", text: message }]);
    setChatInput("");
    setChatBusy(true);
    setError("");
    try {
      const result = await chatWithLeader(message);
      setChatMessages((prev) => [
        ...prev,
        { role: "leader", text: result.reply || "(tidak ada balasan)" },
      ]);
      if (result.executed) void loadRobot();
    } catch (chatError) {
      setError(errorMessage(chatError));
      setChatMessages((prev) => [
        ...prev,
        { role: "leader", text: "Gagal menghubungi AI Leader." },
      ]);
    } finally {
      setChatBusy(false);
    }
  }

  async function loadRobot() {
    try {
      const next = await fetchCorporateRobot();
      setStatus(next);
      setError("");
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadRobot();
    // Polling jarang: setiap panggilan membaca beberapa tabel D1, dan kuota
    // baca gratis platform pernah habis karena panel terbuka lama.
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRobot();
    }, 5 * 60_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveRobotChatId() {
    if (!chatId.trim()) return;
    setBusy("telegram");
    setError("");
    try {
      const next = await saveCorporateRobotSettings({
        telegramChatId: chatId.trim(),
      });
      setStatus(next);
      setChatId("");
      setNotice("Chat ID Telegram disimpan.");
    } catch (settingsError) {
      setError(errorMessage(settingsError));
    } finally {
      setBusy("");
    }
  }

  async function detectRobotChatId() {
    setBusy("telegram");
    setError("");
    setNotice("");
    try {
      const result = await detectCorporateRobotTelegram();
      if (!result.ok) {
        setError(result.message);
        return;
      }
      await loadRobot();
      setNotice(result.message);
    } catch (detectError) {
      setError(errorMessage(detectError));
    } finally {
      setBusy("");
    }
  }

  async function auditRelabel() {
    setRelabelBusy("audit");
    setError("");
    setNotice("");
    try {
      const plan = await relabelCorporateRegions(false);
      setRelabel(plan);
      setNotice(
        plan.changed > 0
          ? `Audit relabel: ${plan.changed} lead akan pindah wilayah, ${plan.unchanged} sudah sesuai.`
          : "Audit relabel: semua label sudah sesuai koordinat dan alamatnya.",
      );
    } catch (auditError) {
      setError(errorMessage(auditError));
    } finally {
      setRelabelBusy("");
    }
  }

  async function applyRelabel() {
    setRelabelBusy("apply");
    setError("");
    setNotice("");
    try {
      // Selalu audit ulang tepat sebelum menulis agar daftar yang dikonfirmasi
      // adalah daftar terbaru, bukan hasil audit lama.
      const plan = await relabelCorporateRegions(false);
      setRelabel(plan);
      if (plan.changed === 0) {
        setNotice("Tidak ada label yang perlu diubah.");
        return;
      }
      const preview = plan.moves
        .slice(0, 8)
        .map((move) => `• ${move.name}: ${move.from} → ${move.to}`)
        .join("\n");
      const confirmed = window.confirm(
        `Terapkan relabel ke ${plan.changed} lead?\n\n${preview}${
          plan.moves.length > 8 ? `\n…dan ${plan.moves.length - 8} lainnya` : ""
        }\n\nHanya label wilayah yang diubah; kontak, screening, dan penawaran tidak dihapus.`,
      );
      if (!confirmed) {
        setNotice("Relabel dibatalkan; tidak ada data yang diubah.");
        return;
      }
      const applied = await relabelCorporateRegions(true);
      setRelabel(applied);
      setNotice(
        `Relabel diterapkan: ${applied.applied} lead dipindah, ${applied.unchanged} tetap.`,
      );
      await loadRobot();
    } catch (applyError) {
      setError(errorMessage(applyError));
    } finally {
      setRelabelBusy("");
    }
  }

  async function testRobotTelegram() {
    setBusy("telegram");
    setError("");
    try {
      const result = await testCorporateRobotTelegram();
      if (result.ok) setNotice(result.message);
      else setError(result.message);
    } catch (telegramError) {
      setError(errorMessage(telegramError));
    } finally {
      setBusy("");
    }
  }

  async function retryRobotTelegram() {
    setBusy("telegram");
    setError("");
    setNotice("");
    try {
      const result = await retryCorporateRobotTelegram();
      if (result.ok) setNotice(result.message);
      else setError(result.message);
      await loadRobot();
    } catch (telegramError) {
      setError(errorMessage(telegramError));
    } finally {
      setBusy("");
    }
  }

  async function reviewSelectedScreening(reviewed: boolean) {
    if (!selected) return;
    setScreeningBusy(true);
    setLeadError("");
    try {
      const result = await reviewCorporateScreening(selected.id, reviewed);
      setNotice(result.message);
      setSelected((previous) =>
        previous
          ? {
              ...previous,
              screeningReviewedAt: result.reviewedAt || "",
            }
          : previous,
      );
      await loadRobot();
    } catch (reviewError) {
      setLeadError(errorMessage(reviewError));
    } finally {
      setScreeningBusy(false);
    }
  }

  async function runLeadSearch(lead: CorporateLead) {
    setLeadSearching(true);
    setLeadError("");
    try {
      const result = await searchCorporateLead(lead.id);
      const next = result.lead;
      const merge = (item: CorporateLead): CorporateLead => ({
        ...item,
        website: next.website || item.website,
        email: next.email || item.email,
        phone: next.phone || item.phone,
        contactName: next.contactName || item.contactName,
        contactRole: next.contactRole || item.contactRole,
        contactUrl: next.contactUrl || item.contactUrl,
        contactSource: next.contactSource || item.contactSource,
        latitude: next.latitude ?? item.latitude,
        longitude: next.longitude ?? item.longitude,
        coordinateAddress: next.coordinateAddress || item.coordinateAddress,
        coordinateSource: next.coordinateSource || item.coordinateSource,
        validationStatus: next.validationStatus || item.validationStatus,
        validationEvidence: next.validationEvidence || item.validationEvidence,
        validatedAt: next.validatedAt || item.validatedAt,
        aiConfidence: next.aiConfidence ?? item.aiConfidence,
      });
      setSelected((previous) =>
        previous && previous.id === next.id ? merge(previous) : previous,
      );
      if (!result.found) {
        if (result.webSearch && !result.webSearch.enabled) {
          setLeadError(
            "Kontak IT belum ditemukan di website. Pencarian LinkedIn dan sumber publik belum aktif; tambahkan EXA_API_KEY pada secret Worker agar robot bisa mencarinya.",
          );
        } else if (result.webSearch?.error) {
          setLeadError(`Kontak IT belum ditemukan. ${result.webSearch.error}`);
        } else {
          setLeadError(
            "Robot belum menemukan nama atau jabatan kontak IT dari website maupun sumber publik.",
          );
        }
      }
    } catch (searchError) {
      setLeadError(errorMessage(searchError));
    } finally {
      setLeadSearching(false);
    }
  }

  const openLead = (lead: CorporateLead, evidence: string[] = []) => {
    setSelected(lead);
    setSelectedEvidence(evidence);
    setLeadError("");
    if (!lead.email || !lead.phone || !lead.contactName) void runLeadSearch(lead);
  };

  const visitSelected = () => {
    if (!selected) return;
    const existing = findCompanyForLead(selected, companies);
    const id = onVisitLead(selected, true);
    setNotice(
      id
        ? existing
          ? `${selected.name} diperbarui di Prospek.`
          : `${selected.name} masuk ke daftar Prospek.`
        : screeningReviewRequired(selected)
          ? `${selected.name}: ${screeningHoldMessage(selected)} Prospek tidak diubah.`
          : `${selected.name} gagal masuk Prospek. Coba lagi.`,
    );
    setSelected(null);
    if (id) onOpenCompany(id);
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Profil · Autopilot</p>
          <h1>Robot AI</h1>

        </div>
        <div className="page-head-actions">
          <button type="button" className="btn btn-secondary" onClick={onOpenProfile}>
            Profil
          </button>
        </div>
      </header>

              <RobotPanel
          companies={companies}
          status={status}
        loading={loading}
        busy={busy}
        error={error}
        notice={notice}
        chatId={chatId}
        onChatIdChange={setChatId}
        onSaveChatId={() => void saveRobotChatId()}
        onDetectChatId={() => void detectRobotChatId()}
        onTestTelegram={() => void testRobotTelegram()}
        onRetryTelegram={() => void retryRobotTelegram()}
        onOpenLead={openLead}
        relabel={relabel}
        relabelBusy={relabelBusy}
        onAuditRelabel={() => void auditRelabel()}
        onApplyRelabel={() => void applyRelabel()}
      />


      <button
        type="button"
        className="robot-leader-fab"
        onClick={() => setChatOpen((open) => !open)}
        aria-label="Buka chat AI Leader"
        title="Chat dengan AI Leader"
      >
        <img
          src="https://static.vecteezy.com/system/resources/previews/049/798/022/non_2x/ai-head-generate-icon-machine-learning-micropchip-symbol-ml-icon-artificial-intelligence-sign-head-illustration-image-isolated-on-white-background-vector.jpg"
          alt="AI Leader"
        />
      </button>

      {chatOpen ? (
        <div className="robot-leader-widget" role="dialog" aria-label="Chat dengan AI Leader">
          <div className="robot-leader-widget-head">
            <img
              src="https://img.magnific.com/premium-vector/ai-assistant-logo-with-human-head-silhouette-chat-bubble-inside-symbolizing-communication_159025-6277.jpg?semt=ais_hybrid&w=740&q=80"
              alt="AI Leader"
              className="robot-leader-widget-banner"
            />
            <button
              type="button"
              className="robot-leader-widget-close"
              onClick={() => setChatOpen(false)}
              aria-label="Tutup chat"
            >
              ×
            </button>
          </div>
          <div className="robot-leader-chat-log">
            {chatMessages.length === 0 ? (
              <p className="stat-note">
                Belum ada percakapan. Coba: "jalankan robot" atau "status tim".
              </p>
            ) : (
              chatMessages.map((msg, index) => (
                <div
                  key={index}
                  className={`robot-leader-chat-msg ${msg.role === "user" ? "user" : "leader"}`}
                >
                  <strong>{msg.role === "user" ? "Anda" : "AI Leader"}</strong>
                  <pre>{msg.text}</pre>
                </div>
              ))
            )}
          </div>
          <div className="robot-leader-chat-input">
            <input
              type="text"
              value={chatInput}
              onChange={(event) => setChatInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void sendLeaderChat();
              }}
              placeholder="Ketik perintah ke AI Leader..."
              disabled={chatBusy}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void sendLeaderChat()}
              disabled={chatBusy || !chatInput.trim()}
            >
              {chatBusy ? "Mengirim…" : "Kirim"}
            </button>
          </div>
        </div>
      ) : null}

      <CorporateLeadDialog
        lead={selected}
        searching={leadSearching}
        error={leadError}
        agentEvidence={selectedEvidence}
        visitLabel="Masuk Prospek"
        screeningBusy={screeningBusy}
        onScreeningReview={reviewSelectedScreening}
        onClose={() => {
          setSelected(null);
          setSelectedEvidence([]);
        }}
        onVisit={visitSelected}
      />
    </div>
  );
}
