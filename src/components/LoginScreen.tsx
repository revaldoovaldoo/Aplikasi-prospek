import loginPhoto from "../assets/1796875128440.jpg";

function PaneMark({ className = "" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 240 240"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id="pane-mark"
          x1="72"
          y1="46"
          x2="176"
          y2="196"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#5ef2ff" />
          <stop offset="0.55" stopColor="#38d6ff" />
          <stop offset="1" stopColor="#2f7bff" />
        </linearGradient>
      </defs>
      <g stroke="url(#pane-mark)" strokeLinecap="round">
        <path d="M120 20a98 98 0 0 1 94 74" strokeWidth="3" opacity=".6" />
        <path d="M42 86a98 98 0 0 1 52-58" strokeWidth="3" opacity=".45" />
        <path d="M24 136a98 98 0 0 0 48 73" strokeWidth="3" opacity=".35" />
        <path d="M120 44a74 74 0 0 1 70 56" strokeWidth="2.4" opacity=".5" />
        <path d="M62 96a74 74 0 0 1 32-42" strokeWidth="2.4" opacity=".4" />
        <path d="M52 138a74 74 0 0 0 32 54" strokeWidth="2.4" opacity=".3" />
      </g>
      <g
        stroke="url(#pane-mark)"
        strokeWidth="8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M92 172V84h26a30 30 0 0 1 0 60h-18" />
        <path d="M92 172v14" />
        <path d="M166 116h22" />
        <path d="M70 62h20a10 10 0 0 1 10 10" />
        <path d="M170 164l-24 8" />
      </g>
      <g fill="#08192b" stroke="url(#pane-mark)" strokeWidth="6">
        <circle cx="58" cy="70" r="10" />
        <circle cx="196" cy="70" r="10" />
        <circle cx="192" cy="170" r="10" />
        <circle cx="62" cy="180" r="10" />
      </g>
    </svg>
  );
}

export default function LoginScreen() {
  return (
    <div className="auth-screen">
      <div className="auth-shell">
        <section className="auth-form-side">
          <div className="auth-wordmark">
            <span className="auth-emblem-mini">
              <PaneMark />
            </span>
            <strong>ISP Management</strong>
          </div>

          <div className="auth-form-body">
            <h1>Welcome Back!</h1>
            <p className="auth-form-sub">Silakan masuk ke akun Anda.</p>

            <form className="auth-form" method="post" action="/auth/owner">
              <label htmlFor="password">Kata sandi</label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                placeholder="Masukkan kata sandi"
                autoFocus
                required
              />
              <button type="submit" className="btn btn-primary btn-block auth-submit">
                Masuk
              </button>
            </form>

            <p className="auth-note">
              Halaman ini hanya untuk pemilik akun. Data prospek dan penawaran
              terbuka setelah Anda masuk.
            </p>
          </div>

          <p className="auth-legal">
            Dengan masuk, Anda setuju bahwa data hanya dipakai untuk mengelola
            prospek dan penawaran.
          </p>
        </section>

        <aside className="auth-art">
          <div className="auth-art-glow" aria-hidden="true" />
          <img
            className="auth-art-photo"
            src={loginPhoto}
            alt="Pane ISP Management System"
          />
        </aside>
      </div>
    </div>
  );
}
