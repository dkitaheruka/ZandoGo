import { useState } from 'react';
import { Check, Copy, Globe2, MessageCircle, Share2 } from 'lucide-react';

interface ShareActionsProps {
  url: string;
  title: string;
  text: string;
  compact?: boolean;
}

export function ShareActions({ url, title, text, compact = false }: ShareActionsProps) {
  const [copied, setCopied] = useState(false);
  const shareUrl = new URL(url, window.location.origin).toString();
  const message = `${title} — ${text} ${shareUrl}`;
  const buttonClass = compact
    ? 'inline-flex min-h-9 items-center gap-1 rounded-lg border border-encre/15 bg-white px-2.5 text-[10px] font-semibold text-nuit hover:border-seve'
    : 'inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-encre/15 bg-white px-3 text-xs font-semibold text-nuit hover:border-seve';

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  async function shareNative() {
    if (!navigator.share) {
      await copyLink();
      return;
    }
    try {
      await navigator.share({ title, text, url: shareUrl });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) await copyLink();
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label={`Partager ${title}`}>
      <button type="button" onClick={shareNative} className={buttonClass} aria-label="Partager l’offre">
        <Share2 className="h-3.5 w-3.5" />{compact ? 'Partager' : 'Partager'}
      </button>
      <a href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer" className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[#128C7E] px-2.5 text-[10px] font-semibold text-white hover:bg-[#0e756a]" aria-label="Partager sur WhatsApp">
        <MessageCircle className="h-3.5 w-3.5" />WhatsApp
      </a>
      <a href={`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`} target="_blank" rel="noreferrer" className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[#1877F2] px-2.5 text-[10px] font-semibold text-white hover:bg-[#0f63d0]" aria-label="Partager sur Facebook">
        <Globe2 className="h-3.5 w-3.5" />Facebook
      </a>
      <button type="button" onClick={copyLink} className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-encre/15 bg-white px-2.5 text-[10px] font-semibold text-nuit hover:border-seve" aria-label="Copier le lien de partage">
        {copied ? <Check className="h-3.5 w-3.5 text-seve" /> : <Copy className="h-3.5 w-3.5" />}{copied ? 'Copié' : 'Lien'}
      </button>
    </div>
  );
}
