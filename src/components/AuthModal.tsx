import { useEffect, useState } from 'react';
import { KeyRound, LogOut, ShieldCheck, UserPlus, X } from 'lucide-react';
import { api, setAuthToken } from '../lib/api';
import { AuthStatusPublic, AuthUserPublic } from '../types';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  authStatus: AuthStatusPublic;
  promptReason?: string | null;
  onAuthenticated: () => Promise<void>;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

export function AuthModal({
  open,
  onClose,
  authStatus,
  promptReason,
  onAuthenticated,
  onNotify,
}: AuthModalProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Owner user-creation controls
  const [users, setUsers] = useState<AuthUserPublic[]>([]);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPass, setNewUserPass] = useState('');
  const [newUserRole, setNewUserRole] = useState<'ADMIN' | 'OPERATOR' | 'READ_ONLY'>('OPERATOR');

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
    if (authStatus.authenticated && authStatus.user?.role === 'OWNER') {
      void api
        .listUsers()
        .then((res) => setUsers(res.users))
        .catch(() => {});
    }
  }, [open, authStatus.authenticated, authStatus.user?.role]);

  if (!open) return null;

  async function handleClaimOwner(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.claimOwner(username.trim(), password);
      setAuthToken(res.token);
      setUsername('');
      setPassword('');
      await onAuthenticated();
      onNotify(`Owner account "${res.user.username}" claimed and signed in.`, 'info');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to claim owner account.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.login(username.trim(), password);
      setAuthToken(res.token);
      setUsername('');
      setPassword('');
      await onAuthenticated();
      onNotify(`Signed in as ${res.user.username} (${res.user.role}).`, 'info');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid credentials.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    api.logout();
    await onAuthenticated();
    onNotify('Signed out. Session token cleared from memory.', 'info');
    onClose();
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.createUser(newUserName.trim(), newUserPass, newUserRole);
      setUsers((prev) => [...prev, res.user]);
      setNewUserName('');
      setNewUserPass('');
      onNotify(`Created ${res.user.role} account "${res.user.username}".`, 'info');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create operator account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Operator access"
    >
      <div
        className="w-full max-w-md rounded-2xl bg-[#0b1019] border border-white/15 p-5 sm:p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-amber-300 text-xs font-medium">
              <KeyRound className="w-3.5 h-3.5" />
              RBAC Operator Access
            </div>
            <h2 className="text-lg font-semibold text-white">
              {authStatus.authenticated
                ? `Active Session · ${authStatus.user?.role}`
                : authStatus.setupRequired
                ? 'First-Run Owner Setup'
                : 'Operator Sign In'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {promptReason && !authStatus.authenticated && (
          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-xs text-amber-100">
            {promptReason}
          </div>
        )}

        {error && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-400/30 text-xs text-red-200">
            {error}
          </div>
        )}

        {authStatus.authenticated && authStatus.user ? (
          <div className="space-y-5">
            <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">Username</span>
                <span className="font-mono-tabular text-white font-medium">{authStatus.user.username}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Role</span>
                <span className="font-mono-tabular text-emerald-400 font-semibold">{authStatus.user.role}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Session Storage</span>
                <span className="text-slate-300">Memory only (cleared on reload)</span>
              </div>
            </div>

            {authStatus.user.role === 'OWNER' && (
              <div className="space-y-3 pt-2 border-t border-white/10">
                <div className="flex items-center gap-2 text-xs font-semibold text-white">
                  <UserPlus className="w-3.5 h-3.5 text-amber-400" />
                  Provision Operator Account
                </div>
                <form onSubmit={handleCreateUser} className="space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      required
                      minLength={3}
                      value={newUserName}
                      onChange={(e) => setNewUserName(e.target.value)}
                      placeholder="Username (3+ chars)"
                      className="min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
                    />
                    <select
                      value={newUserRole}
                      onChange={(e) => setNewUserRole(e.target.value as 'ADMIN' | 'OPERATOR' | 'READ_ONLY')}
                      className="min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
                    >
                      <option value="OPERATOR">OPERATOR</option>
                      <option value="ADMIN">ADMIN</option>
                      <option value="READ_ONLY">READ_ONLY</option>
                    </select>
                  </div>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={newUserPass}
                    onChange={(e) => setNewUserPass(e.target.value)}
                    placeholder="Password (8+ chars)"
                    className="w-full min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full min-h-[40px] rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer disabled:opacity-45"
                  >
                    Create Account
                  </button>
                </form>

                {users.length > 0 && (
                  <div className="divide-y divide-white/10 max-h-36 overflow-y-auto text-xs pt-1">
                    {users.map((u) => (
                      <div key={u.id} className="py-2 flex items-center justify-between gap-2">
                        <span className="font-mono-tabular text-slate-200">{u.username}</span>
                        <span className="font-mono-tabular text-slate-400">
                          {u.role} · {u.source === 'ENV' ? 'ENV' : 'CLAIMED'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleLogout}
              className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-white cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>
        ) : authStatus.setupRequired ? (
          <form onSubmit={handleClaimOwner} className="space-y-4">
            <p className="text-xs text-slate-400 leading-relaxed">
              No Owner credentials are configured yet. Claim the single Owner account now to unlock
              RBAC-protected trading, risk controls, and network switching. Once claimed, this setup
              endpoint locks permanently.
            </p>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Owner Username</span>
              <input
                type="text"
                required
                minLength={3}
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="owner"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Owner Password (8+ chars)</span>
              <input
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer disabled:opacity-45"
            >
              <ShieldCheck className="w-4 h-4" />
              {busy ? 'Claiming…' : 'Claim Owner Account'}
            </button>
            <p className="text-[11px] text-slate-500">
              Tokens are stored strictly in runtime memory and never persisted to browser storage.
            </p>
          </form>
        ) : (
          <form onSubmit={handleLogin} className="space-y-4">
            <p className="text-xs text-slate-400">
              Sign in with your Owner, Admin, or Operator credentials. Read-only monitoring stays
              available without signing in.
            </p>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Username</span>
              <input
                type="text"
                required
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Password</span>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[44px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer disabled:opacity-45"
            >
              {busy ? 'Signing in…' : 'Sign In'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
