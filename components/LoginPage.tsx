import React, { useState, useEffect } from 'react';
import { User } from '../types';
import { Lock, User as UserIcon, Loader2, Info, Eye, EyeOff, CheckSquare, Database, KeyRound, ShieldCheck, Check } from 'lucide-react';
import { verifyUserCredentials, changePassword, resetPassword } from '../services/apiService';
import { getProxyImageUrl } from '../src/utils';

interface LoginPageProps {
  onLoginSuccess: (user: User, remember: boolean) => void;
  users: User[];
  dbReady?: boolean;
  sessionNotice?: string;
}

export function LoginPage({ onLoginSuccess, users, dbReady = false, sessionNotice }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  // First-time password change modal state
  const [showForceChangeModal, setShowForceChangeModal] = useState(false);
  const [tempLoggedInUser, setTempLoggedInUser] = useState<User | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showForceNewPw, setShowForceNewPw] = useState(false);
  const [showForceConfirmPw, setShowForceConfirmPw] = useState(false);
  const [changeError, setChangeError] = useState('');
  const [changeLoading, setChangeLoading] = useState(false);

  // Direct reset password modal state (không cần OTP, kiểm tra username/email duy nhất)
  const [showForgotPasswordModal, setShowForgotPasswordModal] = useState(false);
  const [forgotIdentifier, setForgotIdentifier] = useState('');
  const [forgotNewPassword, setForgotNewPassword] = useState('');
  const [forgotConfirmPassword, setForgotConfirmPassword] = useState('');
  const [showForgotNewPw, setShowForgotNewPw] = useState(false);
  const [showForgotConfirmPw, setShowForgotConfirmPw] = useState(false);
  const [forgotError, setForgotError] = useState('');
  const [forgotLoading, setForgotLoading] = useState(false);
  const [successNotice, setSuccessNotice] = useState('');

  const forceCheckLength = newPassword.length >= 6;
  const forceCheckLowerUpper = /[a-z]/.test(newPassword) && /[A-Z]/.test(newPassword);
  const forgotCheckLength = forgotNewPassword.length >= 6;
  const forgotCheckLowerUpper = /[a-z]/.test(forgotNewPassword) && /[A-Z]/.test(forgotNewPassword);

  useEffect(() => {
    const savedUsername = localStorage.getItem('aatn_saved_username');
    if (savedUsername) {
      setUsername(savedUsername);
      setRememberMe(true);
    }
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dbReady) return; 
    
    setError('');
    setSuccessNotice('');
    setIsLoading(true);

    try {
        const loginData = await verifyUserCredentials(username, password);
        
        if (loginData && loginData.user) {
            if (rememberMe) {
                localStorage.setItem('aatn_saved_username', username);
            } else {
                localStorage.removeItem('aatn_saved_username');
            }

            if (loginData.token) {
                try {
                    if (rememberMe) {
                        localStorage.setItem('aatn_qms_token', loginData.token);
                        sessionStorage.removeItem('aatn_qms_token');
                    } else {
                        sessionStorage.setItem('aatn_qms_token', loginData.token);
                        localStorage.removeItem('aatn_qms_token');
                    }
                } catch {
                    try { localStorage.setItem('aatn_qms_token', loginData.token); } catch {}
                }
            }

            // Check if user requires password change on first login
            if (loginData.user.requirePasswordChange || loginData.user.require_password_change) {
                setTempLoggedInUser(loginData.user);
                setShowForceChangeModal(true);
            } else {
                onLoginSuccess(loginData.user, rememberMe);
            }
        } else {
            setError('Tên đăng nhập hoặc mật khẩu không đúng');
        }
    } catch (err: any) {
        console.error("Login attempt failed", err);
        const rawMsg = String(err?.message || '').trim();
        if (err?.status === 401 || err?.status === 403 || err?.status === 400) {
            setError(rawMsg || 'Tên đăng nhập hoặc mật khẩu không đúng');
        } else {
            setError(rawMsg ? `Lỗi kết nối: ${rawMsg}` : 'Không thể kết nối máy chủ QMS');
        }
    } finally {
        setIsLoading(false);
    }
  };

  const handleForceChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setChangeError('');

    if (newPassword !== confirmNewPassword) {
        setChangeError('Mật khẩu mới và xác nhận mật khẩu không khớp');
        return;
    }

    if (newPassword.length < 6) {
        setChangeError('Mật khẩu mới phải có tối thiểu 6 ký tự');
        return;
    }

    if (!/[a-z]/.test(newPassword) || !/[A-Z]/.test(newPassword)) {
        setChangeError('Mật khẩu mới bắt buộc phải chứa cả ký tự hoa và thường');
        return;
    }

    setChangeLoading(true);
    try {
        await changePassword(newPassword);
        setShowForceChangeModal(false);
        localStorage.removeItem('aatn_qms_token');
        sessionStorage.removeItem('aatn_qms_token');
        setPassword('');
        setNewPassword('');
        setConfirmNewPassword('');
        setTempLoggedInUser(null);
        setSuccessNotice('Đổi mật khẩu thành công! Vui lòng đăng nhập bằng mật khẩu mới.');
    } catch (err: any) {
        setChangeError(err.message || 'Đổi mật khẩu thất bại');
    } finally {
        setChangeLoading(false);
    }
  };

  const handleDirectResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotError('');

    const cleanIdentifier = forgotIdentifier.trim();
    if (!cleanIdentifier) {
        setForgotError('Vui lòng nhập Tên đăng nhập hoặc Email duy nhất của tài khoản.');
        return;
    }

    if (forgotNewPassword !== forgotConfirmPassword) {
        setForgotError('Mật khẩu mới và xác nhận mật khẩu không khớp');
        return;
    }

    if (forgotNewPassword.length < 6) {
        setForgotError('Mật khẩu mới phải có tối thiểu 6 ký tự');
        return;
    }

    if (!/[a-z]/.test(forgotNewPassword) || !/[A-Z]/.test(forgotNewPassword)) {
        setForgotError('Mật khẩu mới bắt buộc phải chứa cả ký tự viết hoa (A-Z) và viết thường (a-z)');
        return;
    }

    setForgotLoading(true);
    try {
        const res = await resetPassword(cleanIdentifier, forgotNewPassword);
        setShowForgotPasswordModal(false);
        setUsername(cleanIdentifier);
        setForgotIdentifier('');
        setForgotNewPassword('');
        setForgotConfirmPassword('');
        setPassword('');
        setError('');
        setSuccessNotice(res?.message || 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập bằng mật khẩu mới.');
    } catch (err: any) {
        setForgotError(err.message || 'Đặt lại mật khẩu thất bại');
    } finally {
        setForgotLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-800/50 flex flex-col items-center justify-center p-4 relative overflow-hidden">
      {/* Background decoration */}
      <div className="absolute inset-0 z-0">
          <img 
            src={getProxyImageUrl("https://images.unsplash.com/photo-1497366216548-37526070297c?auto=format&fit=crop&q=80&w=1920")} 
            alt="Background" 
            className="w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-[2px]"></div>
      </div>

      <div className="max-w-md w-full bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-100 dark:border-slate-800 overflow-hidden z-10 animate-in fade-in zoom-in duration-300">
        
        {/* Header with Logo */}
        <div className="bg-white dark:bg-slate-900 p-8 pb-4 text-center flex flex-col items-center border-b border-slate-50">
            <div className="mb-2 relative w-full flex justify-center">
                <div className="flex flex-col items-center">
                    <img 
                        src={getProxyImageUrl("https://lh3.googleusercontent.com/d/1bDMxj465lBlBF0IJY7R-93MxkulDeMND")} 
                        alt="AA Corporation Logo" 
                        className="h-24 object-contain" 
                        referrerPolicy="no-referrer"
                    />
                </div>
            </div>
            
            <h2 className="text-lg font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wide mt-2">Hệ thống QA/QC</h2>
        </div>

        {/* Form */}
        <div className="p-8 pt-6">
          <form onSubmit={handleSubmit} className="space-y-5">
            {!dbReady && (
              <div className="bg-blue-50 dark:bg-slate-800/80 border border-blue-100 dark:border-slate-700 p-4 rounded-xl flex items-center gap-3 animate-pulse">
                <Database className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                <div className="flex-1">
                  <p className="text-[10px] font-black text-blue-700 uppercase tracking-widest leading-none">Database Initialization</p>
                  <p className="text-[10px] text-blue-500 font-bold mt-1">Đang cấu hình dữ liệu ISO... Vui lòng đợi trong giây lát.</p>
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-500 uppercase mb-1.5 ml-1">Tên đăng nhập</label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <UserIcon className="h-5 w-5 text-slate-400 group-focus-within:text-blue-600 transition-colors" />
                </div>
                <input
                  type="text"
                  name="username"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={!dbReady || isLoading}
                  className="pl-10 pr-3 block w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 rounded-lg py-2.5 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white dark:bg-slate-900 focus:border-transparent transition-all disabled:opacity-50"
                  placeholder="Tên đăng nhập, Email hoặc MSNV..."
                  required
                />
              </div>
            </div>

            <div>
              <div className="flex justify-between items-center mb-1 ml-1">
                <label className="block text-xs font-bold text-slate-500 uppercase">Mật khẩu</label>
                <button
                  type="button"
                  onClick={() => {
                    setForgotIdentifier(username.trim());
                    setForgotError('');
                    setForgotNewPassword('');
                    setForgotConfirmPassword('');
                    setShowForgotPasswordModal(true);
                  }}
                  className="min-h-[44px] lg:min-h-[32px] px-2 -mr-2 inline-flex items-center text-xs font-bold text-blue-600 hover:text-blue-700 hover:underline rounded-lg"
                >
                  Quên / Đổi mật khẩu?
                </button>
              </div>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <Lock className="h-5 w-5 text-slate-400 group-focus-within:text-blue-600 transition-colors" />
                </div>
                <input
                  type={showPassword ? "text" : "password"}
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={!dbReady || isLoading}
                  className="pl-10 pr-12 block w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 rounded-lg py-2.5 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white dark:bg-slate-900 focus:border-transparent transition-all disabled:opacity-50"
                  placeholder="••••••"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                  className="absolute inset-y-0 right-0 min-w-[44px] flex items-center justify-center text-slate-400 hover:text-blue-600 focus:outline-none transition-colors rounded-r-lg"
                >
                  {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                </button>
              </div>
            </div>
            
            {/* Remember Me Checkbox */}
            <div 
                className={`flex items-center min-h-[44px] py-1 cursor-pointer group ${(!dbReady || isLoading) ? 'pointer-events-none opacity-50' : ''}`} 
                onClick={() => dbReady && !isLoading && setRememberMe(!rememberMe)}
            >
                <div className={`mr-3 w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-all ${rememberMe ? 'bg-blue-600 border-blue-600' : 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 group-hover:border-blue-400'}`}>
                    {rememberMe && <CheckSquare className="w-4 h-4 text-white" />}
                </div>
                <div className="flex flex-col select-none">
                    <span className={`text-sm font-bold ${rememberMe ? 'text-blue-700' : 'text-slate-600 dark:text-slate-400'}`}>
                        Ghi nhớ đăng nhập
                    </span>
                    <span className="text-[10px] text-slate-400 font-medium">
                        Tự động điền thông tin & Giữ phiên đăng nhập
                    </span>
                </div>
            </div>

            {!error && !successNotice && sessionNotice && (
              <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs p-3 rounded-lg flex items-start gap-2">
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                <span>{sessionNotice}</span>
              </div>
            )}

            {successNotice && (
              <div className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs p-3 rounded-lg flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                <span>{successNotice}</span>
              </div>
            )}

            {error && (
              <div className="bg-red-50 dark:bg-red-900/20 border border-red-100 text-red-600 dark:text-red-400 text-sm p-3 rounded-lg flex items-center animate-shake">
                 <Info className="w-4 h-4 mr-2 flex-shrink-0" />
                 <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading || !dbReady}
              className="w-full min-h-[44px] flex justify-center items-center py-3 px-4 border border-transparent rounded-lg shadow-lg shadow-blue-700/30 text-sm font-bold text-white bg-blue-700 hover:bg-blue-800 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 disabled:bg-slate-400 disabled:shadow-none disabled:cursor-not-allowed transition-all transform active:scale-[0.98]"
            >
              {isLoading ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin mr-2" />
                    ĐANG XÁC THỰC...
                  </>
              ) : !dbReady ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin mr-2" />
                  ĐANG KHỞI TẠO CƠ SỞ DỮ LIỆU...
                </>
              ) : (
                'ĐĂNG NHẬP'
              )}
            </button>
          </form>
        </div>
      </div>
      <p className="mt-6 text-center text-xs text-white/80 font-medium shadow-sm">
        © 2024 AA Corporation. Interior Solutions Since 1989.
      </p>

      {/* First-time Force Change Password Modal */}
      {showForceChangeModal && (
        <div className="fixed inset-0 z-[220] flex items-center justify-center p-2 sm:p-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] bg-slate-900/70 backdrop-blur-sm animate-in fade-in overflow-hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-md w-full max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] border border-slate-100 dark:border-slate-800 flex flex-col overflow-hidden">
            <div className="bg-blue-600 p-4 sm:p-5 text-white text-center shrink-0">
              <div className="w-11 h-11 bg-white/20 rounded-full flex items-center justify-center mx-auto mb-2">
                <ShieldCheck className="w-6 h-6 text-white" />
              </div>
              <h3 className="text-lg font-bold">Đổi Mật Khẩu Lần Đầu</h3>
              <p className="text-xs text-blue-100 mt-1">
                {tempLoggedInUser?.name ? `Xin chào ${tempLoggedInUser.name}, vui lòng ` : 'Vui lòng '}
                thiết lập mật khẩu mới để bảo mật tài khoản.
              </p>
            </div>

            <form onSubmit={handleForceChangePassword} className="p-4 sm:p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
              {changeError && (
                <div className="bg-red-50 text-red-600 text-xs p-3 rounded-lg flex items-center gap-2">
                  <Info className="w-4 h-4 shrink-0" />
                  <span>{changeError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase mb-1">Mật khẩu mới</label>
                <div className="relative">
                  <input
                    type={showForceNewPw ? "text" : "password"}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Tối thiểu 6 ký tự (có chữ hoa & thường)"
                    className="w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 rounded-lg pl-3 pr-12 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowForceNewPw(v => !v)}
                    aria-label={showForceNewPw ? "Ẩn mật khẩu mới" : "Hiện mật khẩu mới"}
                    className="absolute inset-y-0 right-0 min-w-[44px] flex items-center justify-center text-slate-400 hover:text-slate-600"
                    tabIndex={-1}
                  >
                    {showForceNewPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <div className="mt-2 p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-700 space-y-1 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <Check className={`w-3.5 h-3.5 ${forceCheckLength ? 'text-emerald-500' : 'text-slate-300'}`} />
                    <span className={forceCheckLength ? 'text-emerald-600 font-medium' : 'text-slate-500'}>Tối thiểu 6 ký tự</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Check className={`w-3.5 h-3.5 ${forceCheckLowerUpper ? 'text-emerald-500' : 'text-slate-300'}`} />
                    <span className={forceCheckLowerUpper ? 'text-emerald-600 font-medium' : 'text-slate-500'}>Có cả chữ hoa (A-Z) và chữ thường (a-z)</span>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase mb-1">Xác nhận mật khẩu mới</label>
                <div className="relative">
                  <input
                    type={showForceConfirmPw ? "text" : "password"}
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu mới"
                    className="w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 rounded-lg pl-3 pr-12 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowForceConfirmPw(v => !v)}
                    aria-label={showForceConfirmPw ? "Ẩn xác nhận mật khẩu" : "Hiện xác nhận mật khẩu"}
                    className="absolute inset-y-0 right-0 min-w-[44px] flex items-center justify-center text-slate-400 hover:text-slate-600"
                    tabIndex={-1}
                  >
                    {showForceConfirmPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={changeLoading || !forceCheckLength || !forceCheckLowerUpper || newPassword !== confirmNewPassword}
                  className="w-full min-h-[44px] py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg shadow-md transition-all flex items-center justify-center disabled:opacity-50"
                >
                  {changeLoading ? <Loader2 className="w-5 h-5 animate-spin mr-2" /> : 'XÁC NHẬN ĐỔI MẬT KHẨU'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Direct Reset Password Modal (Không cần xác minh OTP, yêu cầu username/email duy nhất) */}
      {showForgotPasswordModal && (
        <div className="fixed inset-0 z-[220] flex items-center justify-center p-2 sm:p-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] bg-slate-900/70 backdrop-blur-sm animate-in fade-in overflow-hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-md w-full max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] border border-slate-100 dark:border-slate-800 flex flex-col overflow-hidden">
            <div className="bg-slate-800 px-4 py-3 sm:py-3.5 text-white flex items-center justify-between shrink-0">
              <div className="flex items-center space-x-3 min-w-0">
                <div className="w-9 h-9 bg-blue-600/30 rounded-full flex items-center justify-center shrink-0">
                  <KeyRound className="w-5 h-5 text-blue-400" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold truncate">Đặt lại mật khẩu</h3>
                  <p className="text-xs text-slate-400 truncate">Theo tên đăng nhập hoặc email duy nhất</p>
                </div>
              </div>
              <button 
                type="button"
                onClick={() => {
                  setShowForgotPasswordModal(false);
                  setForgotError('');
                }}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] lg:min-w-[36px] lg:min-h-[36px] -my-1.5 -mr-1.5 flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors shrink-0"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleDirectResetPassword} className="p-4 sm:p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
              {forgotError && (
                <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 text-red-700 dark:text-red-300 text-xs p-3 rounded-lg flex items-start gap-2">
                  <Info className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{forgotError}</span>
                </div>
              )}

              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Nhập đúng <strong>Tên đăng nhập</strong> hoặc <strong>Email duy nhất</strong> của tài khoản để đặt lại mật khẩu mới trực tiếp (không cần mã xác minh).
              </p>

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase mb-1">Tên đăng nhập hoặc Email *</label>
                <div className="relative">
                  <UserIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="text"
                    value={forgotIdentifier}
                    onChange={(e) => setForgotIdentifier(e.target.value)}
                    placeholder="vd: ten.nv@aacorporation.com"
                    className="pl-10 pr-3 w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 rounded-lg py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase mb-1">Mật khẩu mới *</label>
                <div className="relative">
                  <input
                    type={showForgotNewPw ? "text" : "password"}
                    value={forgotNewPassword}
                    onChange={(e) => setForgotNewPassword(e.target.value)}
                    placeholder="Tối thiểu 6 ký tự (có chữ hoa & thường)"
                    className="w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 rounded-lg pl-3 pr-12 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowForgotNewPw(v => !v)}
                    aria-label={showForgotNewPw ? "Ẩn mật khẩu mới" : "Hiện mật khẩu mới"}
                    className="absolute inset-y-0 right-0 min-w-[44px] flex items-center justify-center text-slate-400 hover:text-slate-600"
                    tabIndex={-1}
                  >
                    {showForgotNewPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <div className="mt-2 p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-700 space-y-1 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <Check className={`w-3.5 h-3.5 ${forgotCheckLength ? 'text-emerald-500' : 'text-slate-300'}`} />
                    <span className={forgotCheckLength ? 'text-emerald-600 font-medium' : 'text-slate-500'}>Độ dài tối thiểu 6 ký tự</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Check className={`w-3.5 h-3.5 ${forgotCheckLowerUpper ? 'text-emerald-500' : 'text-slate-300'}`} />
                    <span className={forgotCheckLowerUpper ? 'text-emerald-600 font-medium' : 'text-slate-500'}>Bắt buộc chứa chữ Hoa (A-Z) và chữ thường (a-z)</span>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase mb-1">Xác nhận mật khẩu mới *</label>
                <div className="relative">
                  <input
                    type={showForgotConfirmPw ? "text" : "password"}
                    value={forgotConfirmPassword}
                    onChange={(e) => setForgotConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu mới"
                    className="w-full min-h-[44px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 rounded-lg pl-3 pr-12 py-2.5 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowForgotConfirmPw(v => !v)}
                    aria-label={showForgotConfirmPw ? "Ẩn xác nhận mật khẩu" : "Hiện xác nhận mật khẩu"}
                    className="absolute inset-y-0 right-0 min-w-[44px] flex items-center justify-center text-slate-400 hover:text-slate-600"
                    tabIndex={-1}
                  >
                    {showForgotConfirmPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="pt-2 flex gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setShowForgotPasswordModal(false);
                    setForgotError('');
                  }}
                  className="flex-1 min-h-[44px] py-2.5 border border-slate-300 dark:border-slate-700 rounded-lg text-sm font-bold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={forgotLoading || !forgotIdentifier.trim() || !forgotCheckLength || !forgotCheckLowerUpper || forgotNewPassword !== forgotConfirmPassword}
                  className="flex-1 min-h-[44px] py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg text-sm shadow-md transition-all flex items-center justify-center disabled:opacity-50"
                >
                  {forgotLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : 'Đặt lại mật khẩu'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
