import { FormEvent, useEffect, useState } from 'react';
import { Truck, CheckCircle2, Lock, Handshake, Save, UserCheck, AlertCircle } from 'lucide-react';
import { api } from '../../lib/api';
import { formatExactUsd, parseExactUsdInput } from '../../lib/money';
import type { StoreDeliveryConfig, VendorDeliveryAgentOption } from '../../lib/types';

const STATUS_LABEL: Record<VendorDeliveryAgentOption['status'], { text: string; cls: string }> = {
  AVAILABLE: { text: 'Disponible', cls: 'text-seve bg-seve/10' },
  BUSY: { text: 'En course', cls: 'text-nuit bg-safran/25' },
  OFFLINE: { text: 'Hors ligne', cls: 'text-encre/60 bg-brume' },
};

export function VendorDeliveryConfigCard({
  storeId,
  canEdit = true,
  onUpdated,
}: {
  storeId: string;
  canEdit?: boolean;
  onUpdated?: (config: StoreDeliveryConfig) => void;
}) {
  const [agents, setAgents] = useState<VendorDeliveryAgentOption[]>([]);
  const [config, setConfig] = useState<StoreDeliveryConfig | null>(null);
  const [defaultAgentId, setDefaultAgentId] = useState<string>('');
  const [fixedFeeInput, setFixedFeeInput] = useState<string>('');
  const [negotiableWithClient, setNegotiableWithClient] = useState<boolean>(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    Promise.all([
      api.get<StoreDeliveryConfig>(`/vendors/stores/${storeId}/delivery-config`),
      api.get<VendorDeliveryAgentOption[]>(`/vendors/stores/${storeId}/delivery-agents`),
    ])
      .then(([cfgRes, agRes]) => {
        if (!active) return;
        const cfg = cfgRes.data;
        setConfig(cfg);
        setDefaultAgentId(cfg.defaultAgentId || '');
        setFixedFeeInput(cfg.fixedFeeUsd !== null && cfg.fixedFeeUsd !== undefined ? String(cfg.fixedFeeUsd) : '');
        setNegotiableWithClient(Boolean(cfg.negotiableWithClient));
        setAgents(agRes.data || []);
        onUpdated?.(cfg);
      })
      .catch(() => {
        if (active) setError('Impossible de charger les paramètres de livraison de la boutique.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [storeId]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!canEdit) return;
    setError(null);
    setNotice(null);

    let fixedFeeUsd: number | null = null;
    if (fixedFeeInput.trim() !== '') {
      const parsed = parseExactUsdInput(fixedFeeInput, {
        min: 0,
        fieldLabel: 'Le tarif fixe de livraison',
      });
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      fixedFeeUsd = parsed.value;
    }

    setSaving(true);
    try {
      const { data } = await api.patch<StoreDeliveryConfig>(
        `/vendors/stores/${storeId}/delivery-config`,
        {
          defaultAgentId: defaultAgentId || null,
          fixedFeeUsd,
          negotiableWithClient,
        },
      );
      setConfig(data);
      setDefaultAgentId(data.defaultAgentId || '');
      setFixedFeeInput(data.fixedFeeUsd !== null ? String(data.fixedFeeUsd) : '');
      setNegotiableWithClient(Boolean(data.negotiableWithClient));
      onUpdated?.(data);
      setNotice('Paramètres de livraison enregistrés. Ils s’appliquent automatiquement aux prochaines commandes.');
      setTimeout(() => setNotice(null), 4000);
    } catch (err: any) {
      setError(
        err?.response?.data?.message || 'Impossible d’enregistrer vos paramètres de livraison.',
      );
    } finally {
      setSaving(false);
    }
  }

  const selectedAgent = agents.find((a) => a.id === defaultAgentId);

  return (
    <section className="rounded-card border border-encre/10 bg-white p-4 shadow-xs sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-encre/10 pb-3">
        <div>
          <div className="flex items-center gap-2 text-xs font-display font-bold uppercase tracking-wider text-nuit">
            <Truck className="h-4 w-4 text-seve" />
            <span>Livreur par défaut & Tarif fixe de la boutique</span>
          </div>
          <p className="mt-0.5 text-xs text-encre/65">
            Choisissez votre livreur habituel et proposez un tarif fixe USD (négociable ou non avec le client).
          </p>
        </div>
        {config && (config.defaultAgentId || config.fixedFeeUsd !== null) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold">
            {config.defaultAgentName && (
              <span className="inline-flex items-center gap-1 rounded bg-seve/10 px-2 py-0.5 text-seve">
                <UserCheck className="h-3 w-3" />
                {config.defaultAgentName}
              </span>
            )}
            {config.fixedFeeUsd !== null && (
              <span className="inline-flex items-center gap-1 rounded bg-safran/20 px-2 py-0.5 font-mono text-nuit tabular-nums">
                ${formatExactUsd(config.fixedFeeUsd)}
                {config.negotiableWithClient ? ' · Négociable' : ' · Fixe'}
              </span>
            )}
          </div>
        )}
      </div>

      {loading ? (
        <p className="py-4 text-xs font-mono text-encre/50">Chargement des livreurs disponibles…</p>
      ) : (
        <form onSubmit={handleSave} className="mt-3.5 space-y-3.5">
          <div className="grid gap-3 md:grid-cols-[1.3fr_0.9fr]">
            <div className="text-xs">
              <label className="mb-1 block font-semibold text-encre/80">
                Agent de livraison par défaut
              </label>
              <select
                value={defaultAgentId}
                disabled={!canEdit || saving}
                onChange={(e) => setDefaultAgentId(e.target.value)}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-3 py-2 text-xs text-nuit outline-none focus:border-seve disabled:opacity-60"
              >
                <option value="">Aucun (laisser le client ou la plateforme choisir)</option>
                {agents.map((agent) => {
                  const status = STATUS_LABEL[agent.status] || STATUS_LABEL.OFFLINE;
                  return (
                    <option key={agent.id} value={agent.id}>
                      {agent.fullName} · {agent.vehicleType} ({status.text})
                      {agent.isOwnAgent ? ' — Dédié boutique' : ''}
                    </option>
                  );
                })}
              </select>
              {selectedAgent && (
                <p className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-encre/70">
                  <span className={`rounded px-1.5 py-0.5 font-semibold ${STATUS_LABEL[selectedAgent.status].cls}`}>
                    {STATUS_LABEL[selectedAgent.status].text}
                  </span>
                  <span>
                    {selectedAgent.isOwnAgent ? 'Livreur rattaché à votre boutique' : 'Coursier vérifié ZandoGo'}
                  </span>
                </p>
              )}
              {agents.length === 0 && (
                <p className="mt-1 text-[11px] text-encre/55">
                  Aucun livreur enregistré pour l’instant. Vous pourrez toujours livrer vous-même.
                </p>
              )}
            </div>

            <div className="text-xs">
              <label className="mb-1 block font-semibold text-encre/80">
                Tarif fixe de livraison ($ USD)
              </label>
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-2 font-mono font-bold text-encre/60">
                  $
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={!canEdit || saving}
                  value={fixedFeeInput}
                  onChange={(e) => setFixedFeeInput(e.target.value)}
                  placeholder="Ex : 3.50 (vide = tarif standard)"
                  className="w-full rounded-card border border-encre/20 bg-brume/30 py-2 pl-7 pr-3 font-mono text-xs font-bold text-nuit outline-none focus:border-seve disabled:opacity-60"
                />
              </div>
              <p className="mt-1 text-[11px] text-encre/55">
                Montant exact (max 2 décimales, aucun arrondissement). Laissez vide pour le tarif standard.
              </p>
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-card border border-encre/10 bg-brume/30 p-3 text-xs">
            <input
              type="checkbox"
              disabled={!canEdit || saving}
              checked={negotiableWithClient}
              onChange={(e) => setNegotiableWithClient(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-seve"
            />
            <span className="space-y-0.5">
              <span className="inline-flex items-center gap-1.5 font-display font-bold text-nuit">
                {negotiableWithClient ? (
                  <Handshake className="h-3.5 w-3.5 text-seve" />
                ) : (
                  <Lock className="h-3.5 w-3.5 text-encre/65" />
                )}
                Autoriser la négociation de ce tarif avec le client
              </span>
              <span className="block text-[11px] text-encre/65">
                {negotiableWithClient
                  ? 'Le tarif affiché sert de base, mais le client peut proposer une contre-offre avant paiement.'
                  : 'Le tarif fixe s’applique directement au paiement sans étape de choix de livreur ni négociation.'}
              </span>
            </span>
          </label>

          {notice && (
            <p className="flex items-center gap-1.5 rounded-card bg-seve/10 px-3 py-2 text-xs font-medium text-seve">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{notice}</span>
            </p>
          )}
          {error && (
            <p className="flex items-center gap-1.5 rounded-card bg-wax/10 px-3 py-2 text-xs font-medium text-wax" role="alert">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </p>
          )}

          {canEdit ? (
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-card bg-seve px-4 py-2 text-xs font-display font-bold text-brume transition hover:bg-seve/90 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? 'Enregistrement…' : 'Enregistrer la livraison par défaut'}</span>
              </button>
            </div>
          ) : (
            <p className="text-[11px] text-encre/55">
              Seul le propriétaire de la boutique peut modifier le livreur et le tarif par défaut.
            </p>
          )}
        </form>
      )}
    </section>
  );
}
