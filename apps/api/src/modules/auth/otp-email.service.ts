import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface OtpEmailResult {
  sent: boolean;
  provider: 'RESEND' | 'BREVO' | 'NONE';
  status: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseFromAddress(raw: string): { name: string; email: string } {
  const trimmed = raw.trim();
  const match = /^([^<]+)<([^>]+)>$/.exec(trimmed);
  if (match) {
    return { name: match[1].trim(), email: match[2].trim() };
  }
  return { name: 'ZandoGo', email: trimmed };
}

/**
 * Service d'envoi des codes OTP par e-mail via API HTTPS (Resend ou Brevo).
 * Compatible avec Render (aucun port SMTP requis) et sans dépendance npm supplémentaire.
 */
@Injectable()
export class OtpEmailService {
  private readonly logger = new Logger(OtpEmailService.name);

  constructor(private readonly config: ConfigService) {}

  private getResendKey(): string {
    return (this.config.get<string>('RESEND_API_KEY') || '').trim();
  }

  private getBrevoKey(): string {
    return (this.config.get<string>('BREVO_API_KEY') || '').trim();
  }

  private getFromAddress(): string {
    return (this.config.get<string>('EMAIL_FROM') || '').trim();
  }

  isConfigured(): boolean {
    return Boolean(this.getResendKey() || (this.getBrevoKey() && this.getFromAddress()));
  }

  async sendOtpEmail(params: {
    to: string;
    code: string;
    purpose: 'VERIFY_ACCOUNT' | 'RESET_PASSWORD';
    fullName?: string | null;
  }): Promise<OtpEmailResult> {
    const recipient = params.to.trim();
    if (!recipient || !recipient.includes('@')) {
      return { sent: false, provider: 'NONE', status: 'INVALID_EMAIL' };
    }

    const resendKey = this.getResendKey();
    const brevoKey = this.getBrevoKey();
    const configuredFrom = this.getFromAddress();

    const isVerify = params.purpose === 'VERIFY_ACCOUNT';
    const subject = isVerify
      ? 'Votre code de vérification ZandoGo'
      : 'Votre code de réinitialisation ZandoGo';
    const actionLabel = isVerify
      ? 'confirmer votre compte ZandoGo'
      : 'réinitialiser votre mot de passe ZandoGo';
    const safeName = escapeHtml((params.fullName || '').trim() || 'Bonjour');
    const greeting = (params.fullName || '').trim() ? `Bonjour ${safeName},` : 'Bonjour,';
    const safeCode = escapeHtml(params.code);

    const text = `${greeting.replace(/<[^>]+>/g, '')}\n\nVotre code OTP pour ${actionLabel} est : ${params.code}\n\nCe code est valable 15 minutes. Ne le partagez avec personne.\n\n— Équipe ZandoGo`;
    const html = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#F6F4EE;color:#172320;border-radius:12px;">
        <div style="background:#172320;color:#F2B84B;padding:14px 18px;border-radius:10px;font-weight:800;font-size:18px;letter-spacing:0.5px;">ZandoGo</div>
        <div style="background:#ffffff;margin-top:16px;padding:22px;border-radius:10px;border:1px solid rgba(23,35,32,0.1);">
          <p style="margin:0 0 12px;font-size:14px;">${greeting}</p>
          <p style="margin:0 0 16px;font-size:14px;line-height:1.5;">Voici votre code de sécurité à 6 chiffres pour ${escapeHtml(actionLabel)} :</p>
          <div style="background:#F6F4EE;border:1px dashed #26735B;border-radius:8px;padding:14px;text-align:center;font-size:28px;font-weight:800;letter-spacing:6px;color:#172320;font-family:monospace;">
            ${safeCode}
          </div>
          <p style="margin:16px 0 0;font-size:12px;color:#555;line-height:1.5;">Ce code expire dans <strong>15 minutes</strong>. Ne le communiquez à personne.</p>
        </div>
      </div>
    `.trim();

    if (resendKey) {
      const from = configuredFrom || 'ZandoGo <onboarding@resend.dev>';
      if (!configuredFrom) {
        this.logger.warn('EMAIL_FROM non défini : utilisation de onboarding@resend.dev pour Resend.');
      }
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: [recipient],
            subject,
            text,
            html,
          }),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          this.logger.warn(`Resend HTTP ${res.status} pour ${recipient}: ${detail.slice(0, 200)}`);
          return { sent: false, provider: 'RESEND', status: `HTTP_${res.status}` };
        }
        return { sent: true, provider: 'RESEND', status: 'ACCEPTED' };
      } catch (err) {
        this.logger.error(`Erreur Resend OTP email : ${String(err)}`);
        return { sent: false, provider: 'RESEND', status: 'NETWORK_ERROR' };
      }
    }

    if (brevoKey && configuredFrom) {
      const sender = parseFromAddress(configuredFrom);
      try {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: {
            'api-key': brevoKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            sender,
            to: [{ email: recipient }],
            subject,
            textContent: text,
            htmlContent: html,
          }),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          this.logger.warn(`Brevo HTTP ${res.status} pour ${recipient}: ${detail.slice(0, 200)}`);
          return { sent: false, provider: 'BREVO', status: `HTTP_${res.status}` };
        }
        return { sent: true, provider: 'BREVO', status: 'ACCEPTED' };
      } catch (err) {
        this.logger.error(`Erreur Brevo OTP email : ${String(err)}`);
        return { sent: false, provider: 'BREVO', status: 'NETWORK_ERROR' };
      }
    }

    return { sent: false, provider: 'NONE', status: 'EMAIL_DELIVERY_NOT_CONFIGURED' };
  }
}
