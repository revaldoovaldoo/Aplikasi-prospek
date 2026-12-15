import { useLayoutEffect, useState } from "react";
import { verifyOwnerPassword } from "../lib/api";
import { Modal } from "./Dialogs";
import { LockIcon } from "./icons";

interface Props {
  open: boolean;
  onClose: () => void;
  onUnlocked: () => void;
}

/** Password PO memakai password log-in yang sama, jadi tidak ada PIN terpisah. */
export default function PasswordUnlockDialog({ open, onClose, onUnlocked }: Props) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    if (!open) return;
    setPassword("");
    setError("");
    setBusy(false);
  }, [open]);

  async function submit() {
    if (busy) return;
    if (!password) {
      setError("Masukkan password log-in.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const valid = await verifyOwnerPassword(password);
      if (!valid) {
        setError("Password salah. Coba lagi.");
        return;
      }
      onUnlocked();
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Password belum bisa diperiksa.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Komisi terkunci"
      subtitle="Masukkan password log-in untuk melihat jumlah komisi. Password ini sama dengan Password PO."
      width={440}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Batal
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={submit}>
            {busy ? "Memproses…" : "Buka komisi"}
          </button>
        </>
      }
    >
      <div className="po-pin-panel">
        <span className="po-pin-emblem">
          <LockIcon size={20} />
        </span>

        <label className="field po-pin-field" htmlFor="owner-unlock-password">
          <span>Password log-in</span>
          <input
            id="owner-unlock-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            placeholder="••••••••"
            onChange={(event) => {
              setPassword(event.target.value);
              setError("");
            }}
          />
          <span className="field-hint">
            Ganti password lewat Profil → Ubah Password log-in.
          </span>
        </label>

        {error ? <p className="form-error">{error}</p> : null}
      </div>
    </Modal>
  );
}
