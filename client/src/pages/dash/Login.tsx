import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Eye, EyeOff, Loader2, Lock, LogIn, ShieldCheck, User } from "lucide-react";
import { login } from "../../lib/auth";

/**
 * Responder sign-in gate for the command console. The citizen field app has
 * no accounts; only responders authenticate, against the portal's JWT login
 * (account lockout + per-IP throttling live server-side).
 */
export default function Login({ onAuthed }: { onAuthed: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    const result = await login(username.trim(), password);
    setBusy(false);
    if (result.ok) {
      onAuthed();
      return;
    }
    setError(result.error ?? "Login failed");
  };

  return (
    <div className="cmd flex h-dvh items-center justify-center bg-dbg px-4">
      <div className="w-full max-w-[360px]">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-dred shadow-lg shadow-dred/20">
            <span className="h-3.5 w-3.5 rounded-full bg-white" />
          </span>
          <div>
            <h1 className="text-[17px] font-semibold tracking-tight text-dink">Beacon Command</h1>
            <p className="mt-1 text-[12.5px] leading-relaxed text-dink2">
              Responder sign-in required. The citizen field app does not need an account.
            </p>
          </div>
        </div>

        <form
          onSubmit={submit}
          className="rounded-2xl border border-dline bg-dpanel p-5 shadow-xl shadow-black/30"
        >
          <label className="block text-[12px] font-medium text-dink2" htmlFor="dash-username">
            Username
          </label>
          <div className="relative mt-1.5">
            <User
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dink3"
            />
            <input
              id="dash-username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={busy}
              placeholder="responder"
              className="w-full rounded-lg border border-dline bg-dpanel2 py-2.5 pl-9 pr-3 text-[13.5px] text-dink placeholder:text-dink3 focus:border-dline2 focus:outline-none disabled:opacity-60"
            />
          </div>

          <label className="mt-4 block text-[12px] font-medium text-dink2" htmlFor="dash-password">
            Password
          </label>
          <div className="relative mt-1.5">
            <Lock
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dink3"
            />
            <input
              id="dash-password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              placeholder="••••••••"
              className="w-full rounded-lg border border-dline bg-dpanel2 py-2.5 pl-9 pr-10 text-[13.5px] text-dink placeholder:text-dink3 focus:border-dline2 focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-dink3 transition-colors hover:text-dink2"
            >
              {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>

          {/* role="alert" so screen readers announce failures immediately */}
          {error && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] leading-relaxed text-dred"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy || !username.trim() || !password}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-lg bg-dred py-2.5 text-[13.5px] font-semibold text-white transition-colors hover:bg-dred/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <LogIn size={16} />}
            {busy ? "Signing in…" : "Sign in"}
          </button>

          <div className="mt-4 flex items-center gap-1.5 text-[11.5px] text-dink3">
            <ShieldCheck size={13} />
            Sessions end automatically; failed attempts lock accounts.
          </div>
        </form>

        <div className="mt-5 text-center">
          <Link
            to="/"
            className="text-[12.5px] font-medium text-dink2 transition-colors hover:text-dink"
          >
            ← Open field app instead
          </Link>
        </div>
      </div>
    </div>
  );
}
