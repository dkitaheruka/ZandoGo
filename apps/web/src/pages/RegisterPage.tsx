import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { GoogleLogin, GoogleOAuthProvider } from '@react-oauth/google';
import { ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { PasswordInput } from '../components/PasswordInput';
import { safeRedirectPath } from '../lib/safe-redirect';

export function RegisterPage() {
  const { register, loginWithGoogle, refreshUser } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirectTarget = safeRedirectPath(searchParams.get('redirect'));
  const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [currency, setCurrency] = useState<'USD' | 'CDF'>('USD');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [otpStep, setOtpStep] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpChannel, setOtpChannel] = useState<string>('');
  const [showManualOtp, setShowManualOtp] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [devOtpPreview, setDevOtpPreview] = useState<string | null>(null);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const result = await register({
        fullName: fullName.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        password,
        preferredCurrency: currency,
      });
      if (result?.verificationPending) {
        const delivery = result.verificationDelivery;
        const sent = Boolean(delivery?.sent);
        setOtpSent(sent);
        setOtpChannel(delivery?.channel || '');
        setDevOtpPreview(result.devOtpPreview || null);
        setShowManualOtp(sent || Boolean(result.devOtpPreview));
        setOtpNotice(
          delivery?.message ||
            (sent
              ? delivery?.channel === 'EMAIL'
                ? 'Un code OTP à 6 chiffres a été envoyé à votre adresse e-mail (vérifiez aussi les spams).'
                : 'Un code OTP à 6 chiffres a été envoyé par SMS.'
              : 'Votre compte est créé et vous êtes connecté ! L’envoi automatique du code OTP (SMS / e-mail) n’est pas encore actif sur la plateforme.'),
        );
        setOtpStep(true);
      } else {
        navigate(redirectTarget, { replace: true });
      }
    } catch (reason) {
      const message = (reason as { response?: { data?: { message?: string | string[] } } })?.response?.data?.message;
      setError(
        Array.isArray(message)
          ? message.join(' ')
          : (message ?? 'Impossible de créer votre compte. Vérifiez vos informations et réessayez.'),
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.post('/auth/verify-otp', { code: otpCode.trim() });
      await refreshUser();
      navigate(redirectTarget, { replace: true });
    } catch (err: any) {
      const msg = err?.response?.data?.message;
      setError(Array.isArray(msg) ? msg.join(' ') : (msg ?? 'Code OTP invalide ou expiré.'));
    } finally {
      setLoading(false);
    }
  }

  async function handleResendOtp() {
    setError(null);
    setOtpNotice(null);
    try {
      const { data } = await api.post<{
        message?: string;
        devOtpPreview?: string;
        sent?: boolean;
        channel?: string;
      }>('/auth/resend-otp');
      if (data?.devOtpPreview) setDevOtpPreview(data.devOtpPreview);
      if (data?.sent) {
        setOtpSent(true);
        setOtpChannel(data.channel || otpChannel);
        setShowManualOtp(true);
      }
      setOtpNotice(
        data?.message ||
          (data?.sent
            ? 'Nouveau code OTP envoyé.'
            : 'Aucun service SMS ou e-mail n’est actif actuellement pour envoyer le code.'),
      );
    } catch {
      setError('Impossible de renvoyer un code pour le moment.');
    }
  }

  return (
    <div className="mx-auto max-w-lg px-3 py-4 sm:px-6 sm:py-8">
      <div className="rounded-card bg-white border border-encre/10 p-4 shadow-xs sm:p-8">
        {!otpStep ? (
          <>
            <h1 className="font-display text-3xl font-bold text-nuit">Créer un compte</h1>
            <p className="mt-2 text-xs text-encre/60">Rejoignez la place de marché ZandoGo et commandez en toute sécurité.</p>

            <form onSubmit={submit} className="mt-6 space-y-4 text-xs">
              <Field label="Nom complet" value={fullName} onChange={setFullName} required autoComplete="name" />
              <Field label="Adresse e-mail (requise pour acheter & retrouver vos adresses)" value={email} onChange={setEmail} type="email" required autoComplete="email" />
              <Field label="Téléphone (+243)" value={phone} onChange={setPhone} type="tel" autoComplete="tel" />

              <div>
                <label htmlFor="register-password" className="mb-1.5 block font-semibold text-encre/80">Mot de passe (10 caractères minimum)</label>
                <PasswordInput
                  id="register-password"
                  required
                  minLength={10}
                  maxLength={64}
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs text-encre outline-none focus:border-seve focus:ring-1 focus:ring-seve"
                />
              </div>

              <div>
                <label htmlFor="register-currency" className="mb-1.5 block font-semibold text-encre/80">Devise préférée</label>
                <select
                  id="register-currency"
                  value={currency}
                  onChange={(event) => setCurrency(event.target.value as typeof currency)}
                  className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs text-encre outline-none focus:border-seve"
                >
                  <option value="USD">Dollar américain (USD $)</option>
                  <option value="CDF">Franc congolais (CDF)</option>
                </select>
              </div>

              {error && <p className="text-xs text-wax font-medium" role="alert">{error}</p>}

              <button
                type="submit"
                disabled={loading || (!email.trim() && !phone.trim())}
                className="w-full rounded-card bg-seve py-3.5 font-display font-bold text-xs text-brume transition shadow-xs hover:bg-seve/90 disabled:opacity-60 mt-2"
              >
                {loading ? 'Création du compte…' : 'Créer mon compte'}
              </button>
            </form>

            {googleClientId && (
              <div className="mt-5 border-t border-encre/10 pt-5">
                <p className="mb-1 text-center text-xs font-semibold text-nuit">Continuer avec un compte existant</p>
                <p className="mb-4 text-center text-[11px] text-encre/55">Google retrouve automatiquement votre compte si l’adresse e-mail correspond.</p>
                <div className="flex justify-center">
                  <GoogleOAuthProvider clientId={googleClientId}>
                    <GoogleLogin
                      text="continue_with"
                      onSuccess={async ({ credential }) => {
                        if (!credential) {
                          setError('Google n’a pas fourni de justificatif de connexion.');
                          return;
                        }
                        setError(null);
                        setLoading(true);
                        try {
                          await loginWithGoogle(credential);
                          navigate(redirectTarget, { replace: true });
                        } catch {
                          setError('Connexion Google impossible. Vérifiez votre compte et réessayez.');
                        } finally {
                          setLoading(false);
                        }
                      }}
                      onError={() => setError('Connexion Google annulée ou indisponible.')}
                      useOneTap={false}
                    />
                  </GoogleOAuthProvider>
                </div>
              </div>
            )}

            <p className="mt-6 text-xs text-encre/60 text-center">
              Déjà inscrit ?{' '}
              <Link
                to={searchParams.get('redirect') ? `/login?redirect=${encodeURIComponent(redirectTarget)}` : '/login'}
                className="text-seve font-semibold hover:underline"
              >
                Se connecter
              </Link>
            </p>
          </>
        ) : (
          <form onSubmit={handleVerifyOtp} className="space-y-4 text-xs">
            <div className="flex items-center gap-2.5 text-seve">
              <ShieldCheck className="w-6 h-6" />
              <h1 className="font-display text-2xl font-bold text-nuit">
                {otpSent || devOtpPreview ? 'Confirmez votre compte' : 'Compte créé avec succès !'}
              </h1>
            </div>
            <p className="text-encre/70 leading-relaxed">
              {otpSent
                ? otpChannel === 'EMAIL'
                  ? `Votre compte est créé. Saisissez le code OTP à 6 chiffres envoyé à ${email.trim() || 'votre adresse e-mail'}.`
                  : `Votre compte est créé. Saisissez le code OTP à 6 chiffres envoyé par SMS au ${phone.trim() || 'numéro indiqué'}.`
                : devOtpPreview
                  ? 'Votre compte est créé. Utilisez le code OTP de test local ci-dessous pour activer votre compte.'
                  : 'Votre compte ZandoGo est prêt et vous êtes déjà connecté. Vous pouvez commander, négocier et utiliser la plateforme immédiatement.'}
            </p>

            {devOtpPreview && (
              <div className="p-3 rounded-card bg-safran/20 border border-safran/50 flex items-center justify-between gap-2">
                <div>
                  <p className="font-display font-bold text-nuit">Code OTP (Mode test local)</p>
                  <p className="font-mono font-bold text-sm text-nuit">{devOtpPreview}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setOtpCode(devOtpPreview)}
                  className="px-3 py-1.5 rounded-card bg-nuit text-safran font-display font-bold text-[11px]"
                >
                  Pré-remplir
                </button>
              </div>
            )}

            {otpNotice && (
              <div
                className={`rounded-card border p-3 font-medium ${
                  otpSent
                    ? 'border-seve/25 bg-seve/10 text-seve'
                    : 'border-safran/50 bg-safran/15 text-nuit'
                }`}
              >
                {otpNotice}
              </div>
            )}

            {showManualOtp ? (
              <>
                <div>
                  <label className="mb-1.5 block font-semibold text-encre/80" htmlFor="register-otp">
                    Code OTP à 6 chiffres
                  </label>
                  <input
                    id="register-otp"
                    type="text"
                    required
                    maxLength={6}
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    placeholder="123456"
                    className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 font-mono text-sm tracking-widest text-nuit outline-none focus:border-seve"
                  />
                </div>

                {error && <p className="text-xs text-wax font-medium" role="alert">{error}</p>}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="submit"
                    disabled={loading || otpCode.trim().length < 4}
                    className="flex-1 rounded-card bg-seve py-3 font-display font-bold text-brume hover:bg-seve/90 disabled:opacity-60"
                  >
                    {loading ? 'Validation…' : 'Activer mon compte'}
                  </button>
                  <button
                    type="button"
                    onClick={handleResendOtp}
                    className="px-4 py-3 rounded-card border border-encre/15 font-semibold text-encre/80 hover:text-nuit"
                  >
                    Renvoyer
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => navigate(redirectTarget, { replace: true })}
                  className="w-full text-center text-[11px] text-encre/55 hover:text-nuit underline pt-1"
                >
                  Vérifier plus tard depuis mon profil →
                </button>
              </>
            ) : (
              <div className="space-y-2.5 pt-1">
                {error && <p className="text-xs text-wax font-medium" role="alert">{error}</p>}
                <button
                  type="button"
                  onClick={() => navigate(redirectTarget, { replace: true })}
                  className="w-full rounded-card bg-seve py-3 font-display font-bold text-brume hover:bg-seve/90 transition"
                >
                  Continuer vers ZandoGo
                </button>
                <div className="flex items-center justify-center gap-4 pt-1 text-[11px]">
                  <button
                    type="button"
                    onClick={handleResendOtp}
                    className="text-seve font-semibold hover:underline"
                  >
                    Réessayer l’envoi du code
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowManualOtp(true)}
                    className="text-encre/60 hover:text-nuit underline"
                  >
                    J’ai déjà un code
                  </button>
                </div>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  required = false,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  autoComplete: string;
}) {
  return (
    <div>
      <label className="mb-1.5 block font-semibold text-encre/80">{label}</label>
      <input
        type={type}
        required={required}
        autoComplete={autoComplete}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs text-encre outline-none focus:border-seve focus:ring-1 focus:ring-seve"
      />
    </div>
  );
}
