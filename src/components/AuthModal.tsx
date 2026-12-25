import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  RotateCcw,
  ShieldCheck,
  UserPlus,
  X,
} from 'lucide-react';
import { api, setAuthToken } from '../lib/api';
import { logOutFirebase, signInWithGoogle } from '../lib/firebase';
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
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'reset'>('login');
  const [username, setUsername] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Password reset (signed-out flow)
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetStep, setResetStep] = useState<'request' | 'confirm'>('request');

  // Signed-in account security
  const [secTab, setSecTab] = useState<'account' | 'security' | 'users'>('account');
  const [currentPass, setCurrentPass] = useState('');
  const [nextPass, setNextPass] = useState('');
  const [verifyEmailInput, setVerifyEmailInput] = useState('');
  const [verifyCodeInput, setVerifyCodeInput] = useState('');
  const [verifyCodeSent, setVerifyCodeSent] = useState(false);

  // Owner user-creation controls
  const [users, setUsers] = useState<AuthUserPublic[]>([]);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPass, setNewUserPass] = useState('');
  const [newUserRole, setNewUserRole] = useState<'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY'>('USER');

  useEffect(() => {
    if (!open) {
      setError(null);
      setInfoMsg(null);
      return;
    }
    if (authStatus.setupRequired && !username) {
      setUsername(authStatus.defaultOwnerEmail ?? 'gxqstudio@gmail.com');
    }
    if (authStatus.authenticated && authStatus.user) {
      setVerifyEmailInput(authStatus.user.email ?? '');
      if (authStatus.user.role === 'OWNER') {
        void api
          .listUsers()
          .then((res) => setUsers(res.users))
          .catch(() => {});
      }
    }
  }, [open, authStatus.setupRequired, authStatus.defaultOwnerEmail, authStatus.authenticated, authStatus.user, username]);

  if (!open) return null;

  async function handleGoogleSignIn() {
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const cred = await signInWithGoogle();
      const idToken = await cred.user.getIdToken();
      setAuthToken(idToken);
      const res = await fetch('/api/auth/firebase-sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: AuthUserPublic;
        error?: string;
      };
      if (!res.ok || !data.user) {
        setAuthToken(null);
        throw new Error(data.error || 'Firebase sign-in sync failed.');
      }
      await onAuthenticated();
      onNotify(`Signed in with Google as ${data.user.username} (${data.user.role}).`, 'info');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleGoogleSignIn() {
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const cred = await signInWithGoogle();
      const idToken = await cred.user.getIdToken();
      setAuthToken(idToken);
      const res = await fetch('/api/auth/firebase-sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: AuthUserPublic;
        error?: string;
      };
      if (!res.ok || !data.user) {
        setAuthToken(null);
        throw new Error(data.error || 'Firebase sign-in sync failed.');
      }
      await onAuthenticated();
      onNotify(`Signed in with Google as ${data.user.username} (${data.user.role}).`, 'info');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleClaimOwner(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const targetUser = username.trim() || authStatus.defaultOwnerEmail || 'gxqstudio@gmail.com';
      const res = await api.claimOwner(targetUser, password);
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
    setInfoMsg(null);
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

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const res = await api.register(
        username.trim(),
        password,
        registerEmail.trim() || undefined
      );
      setAuthToken(res.token);
      setUsername('');
      setRegisterEmail('');
      setPassword('');
      await onAuthenticated();
      onNotify(
        `Registered account "${res.user.username}" (USER). Provision your isolated Smart Wallet in the Wallet tab.`,
        'info'
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register account.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestReset(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const res = await api.requestPasswordReset(resetIdentifier.trim());
      setResetStep('confirm');
      if (res.devResetToken) {
        setResetToken(res.devResetToken);
        setInfoMsg(
          `Reset token issued (non-production local preview): ${res.devResetToken}. Enter a strong new password below.`
        );
      } else {
        setInfoMsg(res.message || 'If the account exists, a reset token has been generated.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to request password reset.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmReset(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      await api.confirmPasswordReset(resetIdentifier.trim(), resetToken.trim(), resetNewPassword);
      setResetToken('');
      setResetNewPassword('');
      setResetStep('request');
      setAuthMode('login');
      setUsername(resetIdentifier.trim());
      setInfoMsg('Password reset complete and all prior sessions revoked. Sign in with your new password.');
      onNotify('Password reset completed. Sign in with your new password.', 'info');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const res = await api.changePassword(currentPass, nextPass);
      setAuthToken(res.token);
      setCurrentPass('');
      setNextPass('');
      await onAuthenticated();
      setInfoMsg('Password updated. All previous session tokens have been revoked.');
      onNotify('Password updated and previous sessions revoked.', 'info');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to change password.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestEmailCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      const res = await api.requestEmailVerification(verifyEmailInput.trim() || undefined);
      setVerifyCodeSent(true);
      if (res.devVerificationCode) {
        setVerifyCodeInput(res.devVerificationCode);
        setInfoMsg(
          `Verification code issued (local dev preview): ${res.devVerificationCode}. Confirm below to mark email verified.`
        );
      } else {
        setInfoMsg('Verification code generated. Enter the 6-digit code to verify your email.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to issue email verification code.');
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyEmail(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      await api.verifyEmailCode(verifyCodeInput.trim());
      setVerifyCodeInput('');
      setVerifyCodeSent(false);
      await onAuthenticated();
      setInfoMsg('Email verified successfully.');
      onNotify('Account email verified.', 'info');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeAllSessions() {
    setError(null);
    setBusy(true);
    try {
      await api.revokeAllAuthSessions();
      api.logout();
      await onAuthenticated();
      onNotify('All active sessions revoked across all clients. Sign in again.', 'warn');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke sessions.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    api.logout();
    void logOutFirebase().catch(() => {});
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
      aria-label="Account & RBAC Security"
    >
      <div
        className="w-full max-w-md rounded-2xl bg-[#0b1019] border border-white/15 p-5 sm:p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-amber-300 text-xs font-medium">
              <KeyRound className="w-3.5 h-3.5" />
              Account &amp; RBAC Security
            </div>
            <h2 className="text-lg font-semibold text-white">
              {authStatus.authenticated
                ? `Active Session · ${authStatus.user?.role}`
                : authStatus.setupRequired
                ? 'First-Run Owner Bootstrap'
                : authMode === 'reset'
                ? 'Reset Account Password'
                : authMode === 'register'
                ? 'Create Trader Account'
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

        {infoMsg && (
          <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-400/30 text-xs text-emerald-200 break-words">
            {infoMsg}
          </div>
        )}

        {error && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-400/30 text-xs text-red-200">
            {error}
          </div>
        )}

        {authStatus.authenticated && authStatus.user ? (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-1 rounded-xl bg-white/[0.04] border border-white/10 p-1">
              <button
                type="button"
                onClick={() => setSecTab('account')}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer ${
                  secTab === 'account' ? 'bg-amber-500/20 text-amber-200' : 'text-slate-400 hover:text-white'
                }`}
              >
                Session
              </button>
              <button
                type="button"
                onClick={() => setSecTab('security')}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer ${
                  secTab === 'security' ? 'bg-amber-500/20 text-amber-200' : 'text-slate-400 hover:text-white'
                }`}
              >
                Security
              </button>
              <button
                type="button"
                disabled={authStatus.user.role !== 'OWNER'}
                onClick={() => setSecTab('users')}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-35 ${
                  secTab === 'users' ? 'bg-amber-500/20 text-amber-200' : 'text-slate-400 hover:text-white'
                }`}
              >
                Users
              </button>
            </div>

            {secTab === 'account' && (
              <div className="space-y-4">
                <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 space-y-2 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Username</span>
                    <span className="font-mono-tabular text-white font-medium break-all">
                      {authStatus.user.username}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Email</span>
                    <span className="font-mono-tabular text-slate-200 flex items-center gap-1.5">
                      {authStatus.user.email || 'Not set'}
                      {authStatus.user.emailVerified ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <span className="text-[10px] text-amber-300">(Unverified)</span>
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Role</span>
                    <span className="font-mono-tabular text-emerald-400 font-semibold">
                      {authStatus.user.role}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Session Storage</span>
                    <span className="text-slate-300">Memory only (cleared on reload)</span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleRevokeAllSessions}
                    className="min-h-[42px] inline-flex items-center justify-center gap-2 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-400/35 text-xs font-semibold text-red-200 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Revoke All Sessions
                  </button>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="min-h-[42px] inline-flex items-center justify-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-white cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Sign Out
                  </button>
                </div>
              </div>
            )}

            {secTab === 'security' && (
              <div className="space-y-4">
                {/* Email Verification */}
                <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/10 space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-white">
                    <span className="inline-flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5 text-amber-300" />
                      Email Verification
                    </span>
                    {authStatus.user.emailVerified && (
                      <span className="text-[10px] text-emerald-300">VERIFIED</span>
                    )}
                  </div>
                  {!authStatus.user.emailVerified ? (
                    <>
                      <form onSubmit={handleRequestEmailCode} className="flex gap-2">
                        <input
                          type="email"
                          required
                          value={verifyEmailInput}
                          onChange={(e) => setVerifyEmailInput(e.target.value)}
                          placeholder="you@domain.com"
                          className="flex-1 min-h-[38px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white"
                        />
                        <button
                          type="submit"
                          disabled={busy}
                          className="min-h-[38px] px-3 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-xs font-semibold text-amber-200 whitespace-nowrap cursor-pointer"
                        >
                          Send Code
                        </button>
                      </form>
                      {verifyCodeSent && (
                        <form onSubmit={handleVerifyEmail} className="flex gap-2">
                          <input
                            type="text"
                            required
                            minLength={6}
                            maxLength={6}
                            value={verifyCodeInput}
                            onChange={(e) => setVerifyCodeInput(e.target.value)}
                            placeholder="6-digit code"
                            className="flex-1 min-h-[38px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs font-mono text-white"
                          />
                          <button
                            type="submit"
                            disabled={busy}
                            className="min-h-[38px] px-3 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-xs font-semibold text-emerald-200 cursor-pointer"
                          >
                            Verify
                          </button>
                        </form>
                      )}
                    </>
                  ) : (
                    <p className="text-[11px] text-slate-400">
                      Email <span className="text-slate-200 font-mono">{authStatus.user.email}</span> is verified.
                    </p>
                  )}
                </div>

                {/* Change Password */}
                <form
                  onSubmit={handleChangePassword}
                  className="p-3.5 rounded-xl bg-white/[0.03] border border-white/10 space-y-2.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Lock className="w-3.5 h-3.5 text-amber-300" />
                    Change Password
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Requires 10+ characters with uppercase, lowercase, and numeric characters. Updating immediately revokes all older sessions.
                  </p>
                  <input
                    type="password"
                    required
                    value={currentPass}
                    onChange={(e) => setCurrentPass(e.target.value)}
                    placeholder="Current password"
                    autoComplete="current-password"
                    className="w-full min-h-[38px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white"
                  />
                  <input
                    type="password"
                    required
                    minLength={10}
                    value={nextPass}
                    onChange={(e) => setNextPass(e.target.value)}
                    placeholder="New strong password (10+ chars, Aa1)"
                    autoComplete="new-password"
                    className="w-full min-h-[38px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white"
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full min-h-[38px] rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer"
                  >
                    {busy ? 'Updating…' : 'Update Password & Rotate Session'}
                  </button>
                </form>
              </div>
            )}

            {secTab === 'users' && authStatus.user.role === 'OWNER' && (
              <div className="space-y-3">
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
                      placeholder="Username or email (3+ chars)"
                      className="min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
                    />
                    <select
                      value={newUserRole}
                      onChange={(e) =>
                        setNewUserRole(e.target.value as 'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY')
                      }
                      className="min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
                    >
                      <option value="USER">USER (Smart Wallet)</option>
                      <option value="OPERATOR">OPERATOR</option>
                      <option value="ADMIN">ADMIN</option>
                      <option value="READ_ONLY">READ_ONLY</option>
                    </select>
                  </div>
                  <input
                    type="password"
                    required
                    minLength={10}
                    value={newUserPass}
                    onChange={(e) => setNewUserPass(e.target.value)}
                    placeholder="Strong password (10+ chars, upper/lower/number)"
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
                  <div className="divide-y divide-white/10 max-h-40 overflow-y-auto text-xs pt-1">
                    {users.map((u) => (
                      <div key={u.id} className="py-2 flex items-center justify-between gap-2">
                        <span className="font-mono-tabular text-slate-200 truncate">{u.username}</span>
                        <span className="font-mono-tabular text-slate-400 shrink-0">
                          {u.role} · {u.source === 'ENV' ? 'ENV' : 'CLAIMED'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : authStatus.setupRequired ? (
          <form onSubmit={handleClaimOwner} className="space-y-4">
            <p className="text-xs text-slate-400 leading-relaxed">
              No Owner credentials exist yet. Claim the initial Owner account (
              <span className="text-amber-200 font-mono">
                {authStatus.defaultOwnerEmail ?? 'gxqstudio@gmail.com'}
              </span>
              ) with a fresh strong password now. No default password is ever hardcoded; once claimed, this bootstrap route locks permanently.
            </p>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Owner Email / Username</span>
              <input
                type="text"
                required
                minLength={3}
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={authStatus.defaultOwnerEmail ?? 'gxqstudio@gmail.com'}
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300">Fresh Strong Password (10+ chars, upper/lower/number)</span>
              <input
                type="password"
                required
                minLength={10}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Choose a unique strong password"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer disabled:opacity-45"
            >
              <ShieldCheck className="w-4 h-4" />
              {busy ? 'Claiming…' : 'Claim Initial Owner Account'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleGoogleSignIn}
              className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-sm cursor-pointer disabled:opacity-45"
            >
              Continue with Google (Firebase Auth)
            </button>
            <p className="text-[11px] text-slate-500">
              Tokens are stored strictly in runtime memory and never persisted to browser storage.
            </p>
          </form>
        ) : (
          <div className="space-y-4">
            <button
              type="button"
              disabled={busy}
              onClick={handleGoogleSignIn}
              className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-white text-slate-950 hover:bg-slate-100 font-semibold text-sm cursor-pointer disabled:opacity-45"
            >
              Continue with Google (Firebase Auth)
            </button>
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <div className="flex-1 h-px bg-white/10" />
              <span>or password sign-in</span>
              <div className="flex-1 h-px bg-white/10" />
            </div>
            <div className="grid grid-cols-3 gap-1 rounded-xl bg-white/[0.04] border border-white/10 p-1">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('login');
                  setError(null);
                }}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                  authMode === 'login'
                    ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('register');
                  setError(null);
                }}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                  authMode === 'register'
                    ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/35'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Register
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('reset');
                  setError(null);
                }}
                className={`min-h-[34px] rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                  authMode === 'reset'
                    ? 'bg-sky-500/20 text-sky-200 border border-sky-400/35'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Reset
              </button>
            </div>

            {authMode === 'reset' ? (
              resetStep === 'request' ? (
                <form onSubmit={handleRequestReset} className="space-y-3.5">
                  <p className="text-xs text-slate-400">
                    Request a single-use 15-minute password reset token. Completing a reset invalidates all active sessions.
                  </p>
                  <label className="block space-y-1.5 text-xs">
                    <span className="text-slate-300">Username or Email</span>
                    <input
                      type="text"
                      required
                      value={resetIdentifier}
                      onChange={(e) => setResetIdentifier(e.target.value)}
                      placeholder="gxqstudio@gmail.com or username"
                      className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full min-h-[42px] rounded-xl bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/40 text-xs font-semibold text-sky-100 cursor-pointer"
                  >
                    {busy ? 'Requesting…' : 'Request Reset Token'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleConfirmReset} className="space-y-3.5">
                  <label className="block space-y-1.5 text-xs">
                    <span className="text-slate-300">Reset Token</span>
                    <input
                      type="text"
                      required
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value)}
                      placeholder="Paste reset token"
                      className="w-full min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs font-mono text-white"
                    />
                  </label>
                  <label className="block space-y-1.5 text-xs">
                    <span className="text-slate-300">New Strong Password (10+ chars, upper/lower/number)</span>
                    <input
                      type="password"
                      required
                      minLength={10}
                      value={resetNewPassword}
                      onChange={(e) => setResetNewPassword(e.target.value)}
                      autoComplete="new-password"
                      className="w-full min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white"
                    />
                  </label>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setResetStep('request')}
                      className="min-h-[40px] px-3 rounded-xl bg-white/5 border border-white/10 text-xs text-slate-300 cursor-pointer"
                    >
                      Back
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="flex-1 min-h-[40px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-xs cursor-pointer"
                    >
                      {busy ? 'Resetting…' : 'Confirm Password Reset'}
                    </button>
                  </div>
                </form>
              )
            ) : (
              <form onSubmit={authMode === 'login' ? handleLogin : handleRegister} className="space-y-3.5">
                <p className="text-xs text-slate-400">
                  {authMode === 'login'
                    ? 'Sign in with your email or username to access your isolated native Smart Wallet and trading controls.'
                    : 'Register an individual USER account to provision your own AES-256-GCM encrypted Solana Smart Wallet per network (non-pooled, zero shared keys).'}
                </p>
                <label className="block space-y-1.5 text-xs">
                  <span className="text-slate-300">
                    {authMode === 'login' ? 'Email or Username' : 'Username'}
                  </span>
                  <input
                    type="text"
                    required
                    minLength={authMode === 'register' ? 3 : 1}
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={authMode === 'register' ? 'trader_name (3+ chars)' : 'gxqstudio@gmail.com'}
                    className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
                  />
                </label>
                {authMode === 'register' && (
                  <label className="block space-y-1.5 text-xs">
                    <span className="text-slate-300">Email (optional, for verification &amp; recovery)</span>
                    <input
                      type="email"
                      autoComplete="email"
                      value={registerEmail}
                      onChange={(e) => setRegisterEmail(e.target.value)}
                      placeholder="trader@example.com"
                      className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-sm text-white focus:border-amber-400/60 focus:outline-none"
                    />
                  </label>
                )}
                <label className="block space-y-1.5 text-xs">
                  <span className="text-slate-300">
                    {authMode === 'register'
                      ? 'Strong Password (10+ chars, upper/lower/number)'
                      : 'Password'}
                  </span>
                  <input
                    type="password"
                    required
                    minLength={authMode === 'register' ? 10 : 1}
                    autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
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
                  {busy
                    ? authMode === 'login'
                      ? 'Signing in…'
                      : 'Creating Account…'
                    : authMode === 'login'
                    ? 'Sign In'
                    : 'Register & Sign In'}
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
