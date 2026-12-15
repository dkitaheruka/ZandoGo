import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, LifeBuoy, Save } from 'lucide-react';
import { AdminLayout } from '../../components/admin/AdminLayout';
import { api } from '../../lib/api';

interface SupportContactConfig {
  isActive: boolean;
  serviceName: string;
  address: string;
  email: string;
  phone: string;
  whatsapp: string;
  hours: string;
}

const emptyConfig: SupportContactConfig = {
  isActive: false,
  serviceName: 'Support ZandoGo',
  address: '',
  email: '',
  phone: '',
  whatsapp: '',
  hours: '',
};

export function SupportContactSettingsPage() {
  const [form, setForm] = useState(emptyConfig);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    api.get<SupportContactConfig>('/platform/support-contact')
      .then(({ data }) => setForm({ ...emptyConfig, ...data }))
      .catch(() => setError('Impossible de charger les coordonnées publiques.'))
      .finally(() => setLoading(false));
  }, []);

  function update(field: keyof SupportContactConfig, value: string | boolean) {
    setForm((current) => ({ ...current, [field]: value }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const { data } = await api.put<SupportContactConfig>('/platform/support-contact', form);
      setForm({ ...emptyConfig, ...data });
      setSuccess('Les coordonnées publiques du support ont été enregistrées.');
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Impossible d’enregistrer les coordonnées.');
    } finally {
      setSaving(false);
    }
  }

  const inputClass = 'mt-1.5 min-h-11 w-full rounded-xl border border-white/15 bg-nuit px-3.5 text-sm text-white outline-none placeholder:text-brume/35 focus:border-safran';

  return (
    <AdminLayout>
      <div className="max-w-3xl space-y-6">
        <header className="border-b border-white/10 pb-5">
          <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-safran"><LifeBuoy className="h-4 w-4" /> Contact public</p>
          <h1 className="mt-1 font-display text-2xl font-bold text-white sm:text-3xl">Coordonnées de l’assistance</h1>
          <p className="mt-2 max-w-2xl text-xs leading-relaxed text-brume/70">Ces informations sont affichées sur la page Aide & Support et proviennent uniquement de ce formulaire. Rien n’est inscrit en dur dans la page publique.</p>
        </header>

        {error && <p role="alert" className="rounded-xl border border-wax/30 bg-wax/10 p-3 text-xs text-wax">{error}</p>}
        {success && <p role="status" className="flex items-center gap-2 rounded-xl border border-seve/30 bg-seve/10 p-3 text-xs text-seve"><CheckCircle2 className="h-4 w-4" />{success}</p>}

        {loading ? <div className="h-72 animate-pulse rounded-2xl bg-white/5" /> : (
          <form onSubmit={handleSubmit} className="space-y-5 rounded-2xl border border-white/10 bg-white/[0.035] p-4 sm:p-6">
            <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border border-white/10 bg-nuit px-4 text-sm font-semibold text-white">
              <input type="checkbox" checked={form.isActive} onChange={(event) => update('isActive', event.target.checked)} className="h-4 w-4 accent-[#176B4D]" />
              Afficher les coordonnées sur la page publique
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="text-xs font-medium text-brume/75 sm:col-span-2">Nom affiché<input required maxLength={100} value={form.serviceName} onChange={(event) => update('serviceName', event.target.value)} placeholder="Assistance ZandoGo" className={inputClass} /></label>
              <label className="text-xs font-medium text-brume/75 sm:col-span-2">Adresse physique<input maxLength={200} value={form.address} onChange={(event) => update('address', event.target.value)} placeholder="Adresse du bureau, ville, pays" className={inputClass} /></label>
              <label className="text-xs font-medium text-brume/75">E-mail<input type="email" maxLength={160} value={form.email} onChange={(event) => update('email', event.target.value)} placeholder="support@exemple.cd" className={inputClass} /></label>
              <label className="text-xs font-medium text-brume/75">Téléphone<input type="tel" maxLength={60} value={form.phone} onChange={(event) => update('phone', event.target.value)} placeholder="+243 …" className={inputClass} /></label>
              <label className="text-xs font-medium text-brume/75">WhatsApp<input type="tel" maxLength={60} value={form.whatsapp} onChange={(event) => update('whatsapp', event.target.value)} placeholder="+243 …" className={inputClass} /></label>
              <label className="text-xs font-medium text-brume/75">Horaires d’assistance<input maxLength={120} value={form.hours} onChange={(event) => update('hours', event.target.value)} placeholder="Lun–Sam, 08 h–18 h" className={inputClass} /></label>
            </div>
            <button type="submit" disabled={saving} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-seve px-5 text-sm font-semibold text-white hover:bg-seve/90 disabled:opacity-50 sm:w-auto"><Save className="h-4 w-4" />{saving ? 'Enregistrement…' : 'Enregistrer les coordonnées'}</button>
          </form>
        )}
      </div>
    </AdminLayout>
  );
}
