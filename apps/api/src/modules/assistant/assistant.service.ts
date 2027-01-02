import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI, Type } from '@google/genai';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AI_LANGUAGE_LABELS,
  AiMessageTone,
  SupportedAiLanguage,
  buildLanguageInstruction,
  buildToneInstruction,
  extractProtectedTokens,
  isValidContextualMessage,
  isValidTranslationOutput,
  normalizeAiLanguage,
} from '../../common/commerce-rules';
import { FinanceService } from '../finance/finance.service';
import { AfricasTalkingSmsService } from '../realtime/africastalking-sms.service';
import type { SmsNotificationKey } from '../realtime/sms-notification-settings';
import {
  AssistantChatDto,
  GenerateBroadcastDraftDto,
  GenerateProductDescriptionDto,
  SmartSearchDto,
  SuggestReplyDto,
  TranslateChatMessageDto,
  TranslateInterfaceDto,
  UpdateAiSettingsDto,
} from './dto/assistant.dto';

export type ActiveAiEngine = 'ollama' | 'gemini' | 'none';

export type ContextualMessageScenario =
  | 'ORDER_PAID_DIGITAL'
  | 'ORDER_PAID_PHYSICAL'
  | 'ORDER_CASH_CONFIRMED'
  | 'PAYMENT_FAILED'
  | 'VENDOR_ORDER_CREDITED'
  | 'DELIVERY_FEE_CREDITED'
  | 'DELIVERY_FEE_PROPOSED'
  | 'DELIVERY_FEE_REJECTED'
  | 'DELIVERY_FEE_APPROVED'
  | 'CASH_PAYMENT_CONFIRMED'
  | 'PAYOUT_REQUESTED'
  | 'PAYOUT_STATUS'
  | 'DELIVERY_COMPLETED'
  | 'DELIVERY_ASSIGNED'
  | 'STORE_CREATED_OR_SERVICE'
  | 'VENDOR_PAYOUT_STATUS'
  | 'DISPUTE_UPDATE'
  | 'KYC_REVIEWED';

export interface ComposeContextualMessageParams {
  scenario: ContextualMessageScenario;
  channel: 'inapp' | 'sms';
  recipientRole: 'CLIENT' | 'VENDOR' | 'DELIVERY';
  recipientName?: string;
  facts: Record<string, string | number | boolean | undefined>;
  requiredTokens?: string[];
  fallbackText: string;
}

export interface AssistantEngineStatus {
  available: boolean;
  mode: 'auto' | 'local' | 'cloud';
  activeEngine: ActiveAiEngine;
  activeModel: string | null;
  ollamaReachable: boolean;
  ollamaModels: string[];
  cloudConfigured: boolean;
  cloudModel: string;
}

const CLOUD_MODEL = 'gemini-4-hydrogen';
const INTERACTIONS_MODEL = 'gemini-helium';

const DIVERSITY_ANGLES = [
  'Chaleureux et accueillant (commence par un mot positif simple et humain)',
  'Direct et dynamique (va droit à l’essentiel avec une touche d’énergie)',
  'Axé confiance et sérénité (rassure sur le suivi ou la sécurité de l’opération)',
  'Axé proximité locale RDC (naturel, respectueux et proche du quotidien à Goma/RDC)',
  'Axé rapidité et fluidité (met en avant la réactivité de la plateforme)',
  'Encourageant et motivant (valorise l’activité du client, vendeur ou livreur)',
  'Clair et structuré (phrase limpide, très facile à lire en un coup d’œil)',
  'Convivial et varié (tournure fraîche et originale, sans formule toute faite)',
];

const BROADCAST_TONE_INSTRUCTIONS: Record<string, string> = {
  WARM: 'Ton chaleureux, bienveillant et proche des utilisateurs en RDC.',
  FORMAL: 'Ton professionnel, institutionnel et rassurant.',
  CONCISE: 'Ton ultra-concis, direct et immédiat.',
  MOTIVATING: 'Ton motivant, positif et encourageant pour stimuler les ventes et l’engagement.',
  PROMOTIONAL: 'Ton commercial attractif et dynamique, sans exagération ni fausses promesses.',
};

const NOTIFICATION_LEAD_IN_VARIATIONS: Record<string, string[]> = {
  'order.': ['Bonne nouvelle : ', 'Mise à jour commande : ', 'Suivi ZandoGo : ', 'Info importante : '],
  'payment.': ['Point paiement : ', 'Mise à jour transaction : ', 'Confirmation ZandoGo : ', ''],
  'delivery.': ['Point livraison : ', 'Suivi course : ', 'Nouveau sur la livraison : ', ''],
  'negotiation.': ['Négociation en cours : ', 'Nouvelle offre : ', 'Point tarifaire : ', ''],
  'dispute.': ['Suivi litige : ', 'Arbitrage ZandoGo : ', 'Information dossier : ', ''],
  'payout.': ['Suivi portefeuille : ', 'Point retrait : ', 'Mise à jour solde : ', ''],
  'vendor_store.': ['Info boutique : ', 'Espace vendeur : ', 'Nouvelle boutique : ', ''],
  'kyc.': ['Vérification compte : ', 'Dossier KYC : ', 'Suivi validation : ', ''],
  'ad.': ['Campagne pub : ', 'Visibilité boutique : ', 'Espace publicité : ', ''],
  'chat.': ['Nouveau message : ', 'Discussion active : ', 'Message reçu : ', ''],
};

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);
  private readonly aiClient: GoogleGenAI | null;
  private readonly recentPhrasingsByScenario = new Map<string, string[]>();
  private readonly alreadyComposedTexts: string[] = [];
  private angleCursor = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
    private readonly sms: AfricasTalkingSmsService,
  ) {
    const geminiKey = this.config.get<string>('GEMINI_API_KEY')?.trim();
    this.aiClient = geminiKey
      ? new GoogleGenAI({
          apiKey: geminiKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        })
      : null;
  }

  private get aiMode(): 'auto' | 'local' | 'cloud' {
    const raw = (this.config.get<string>('AI_MODE') || 'auto').toLowerCase();
    if (raw === 'local' || raw === 'cloud') return raw;
    return 'auto';
  }

  private get ollamaBaseUrl(): string {
    return (this.config.get<string>('OLLAMA_BASE_URL') || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  }

  private pickPreferredOllamaModel(models: string[], requestedModel?: string): string | null {
    if (!models.length) return null;
    if (requestedModel && models.includes(requestedModel)) {
      return requestedModel;
    }
    const envModel = this.config.get<string>('OLLAMA_MODEL')?.trim();
    if (envModel && models.includes(envModel)) {
      return envModel;
    }
    const preferredPatterns = ['qwen2.5', 'llama3', 'mistral', 'gemma', 'deepseek', 'phi'];
    for (const pattern of preferredPatterns) {
      const match = models.find((m) => m.toLowerCase().includes(pattern));
      if (match) return match;
    }
    return models[0];
  }

  private async probeOllamaModels(): Promise<{ reachable: boolean; models: string[] }> {
    if (this.aiMode === 'cloud') {
      return { reachable: false, models: [] };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await fetch(`${this.ollamaBaseUrl}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return { reachable: false, models: [] };
      }
      const data = (await res.json()) as { models?: { name?: string; model?: string }[] };
      const allModels = (data.models || [])
        .map((m) => m.name || m.model || '')
        .filter((name) => Boolean(name) && !/embed|nomic|bge|minilm/i.test(name));
      return { reachable: true, models: allModels };
    } catch {
      return { reachable: false, models: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  async getStatus(preferredModel?: string): Promise<AssistantEngineStatus> {
    const mode = this.aiMode;
    const cloudConfigured = Boolean(this.aiClient);
    const probe = await this.probeOllamaModels();
    const chosenLocal = this.pickPreferredOllamaModel(probe.models, preferredModel);

    if (mode !== 'cloud' && chosenLocal) {
      return {
        available: true,
        mode,
        activeEngine: 'ollama',
        activeModel: chosenLocal,
        ollamaReachable: true,
        ollamaModels: probe.models,
        cloudConfigured,
        cloudModel: CLOUD_MODEL,
      };
    }

    if (mode !== 'local' && cloudConfigured) {
      return {
        available: true,
        mode,
        activeEngine: 'gemini',
        activeModel: CLOUD_MODEL,
        ollamaReachable: probe.reachable,
        ollamaModels: probe.models,
        cloudConfigured: true,
        cloudModel: CLOUD_MODEL,
      };
    }

    return {
      available: false,
      mode,
      activeEngine: 'none',
      activeModel: null,
      ollamaReachable: probe.reachable,
      ollamaModels: probe.models,
      cloudConfigured,
      cloudModel: CLOUD_MODEL,
    };
  }

  private async runOllamaChat(
    model: string,
    systemInstruction: string,
    messages: { role: 'user' | 'assistant'; content: string }[],
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(`${this.ollamaBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            { role: 'system', content: systemInstruction },
            ...messages,
          ],
        }),
      });
      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Ollama HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const data = (await res.json()) as { message?: { content?: string }; response?: string };
      const text = (data.message?.content || data.response || '').trim();
      if (!text) {
        throw new Error('Réponse vide retournée par le modèle local Ollama.');
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  private async runGeminiText(
    systemInstruction: string,
    messages: { role: 'user' | 'assistant'; content: string }[],
  ): Promise<string> {
    if (!this.aiClient) {
      throw new ServiceUnavailableException(
        "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    const transcript =
      messages.length === 1
        ? messages[0].content
        : messages
            .map((m) => `${m.role === 'user' ? 'Utilisateur' : 'Assistant'} : ${m.content}`)
            .join('\n\n');

    try {
      const response = await this.aiClient.models.generateContent({
        model: CLOUD_MODEL,
        contents: transcript,
        config: {
          systemInstruction,
        },
      });
      const text = (response.text || '').trim();
      if (!text) {
        throw new BadGatewayException("L'assistant n'a pas pu préparer une réponse. Réessayez.");
      }
      return text;
    } catch (err: any) {
      this.logger.warn(`Erreur Gemini API: ${err?.message || err}`);
      if (err?.status === 403 || err?.status === 400) {
        throw new ServiceUnavailableException(
          "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
        );
      }
      if (err?.status === 429) {
        throw new ServiceUnavailableException(
          "L'assistant reçoit beaucoup de demandes. Réessayez dans un instant.",
        );
      }
      throw new BadGatewayException(
        "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }
  }

  private async executeHybridText(
    systemInstruction: string,
    messages: { role: 'user' | 'assistant'; content: string }[],
    preferredModel?: string,
  ): Promise<{ reply: string; engine: ActiveAiEngine; model: string }> {
    const status = await this.getStatus(preferredModel);

    if (!status.available || !status.activeModel) {
      throw new ServiceUnavailableException(
        "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    if (status.activeEngine === 'ollama') {
      try {
        const reply = await this.runOllamaChat(status.activeModel, systemInstruction, messages);
        return { reply, engine: 'ollama', model: status.activeModel };
      } catch (err: any) {
        this.logger.warn(`Ollama local indisponible pendant la requête (${err?.message}).`);
        if (status.mode === 'auto' && status.cloudConfigured) {
          const reply = await this.runGeminiText(systemInstruction, messages);
          return { reply, engine: 'gemini', model: CLOUD_MODEL };
        }
        throw new BadGatewayException(
          "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
        );
      }
    }

    const reply = await this.runGeminiText(systemInstruction, messages);
    return { reply, engine: 'gemini', model: CLOUD_MODEL };
  }

  private async buildMarketplaceContext(): Promise<string> {
    const [pricing, categories, products, activeStores, transportSettings] = await Promise.all([
      this.finance.getPlatformPricing(),
      this.prisma.category.findMany({ take: 25, orderBy: { name: 'asc' } }),
      this.prisma.product.findMany({
        where: { status: 'ACTIVE' },
        take: 14,
        orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
        select: {
          title: true,
          basePriceUsd: true,
          store: { select: { storeName: true, isCertified: true } },
          category: { select: { name: true } },
        },
      }),
      this.prisma.vendorStore.findMany({
        where: { status: 'ACTIVE' },
        take: 25,
        select: { id: true, storeName: true },
      }),
      this.prisma.platformSetting.findMany({
        where: { key: { startsWith: 'store_transport:' } },
        take: 10,
      }),
    ]);

    const storeNameById = new Map(activeStores.map((s) => [s.id, s.storeName]));
    const catList = categories.map((c) => c.name).join(', ');
    const prodList = products
      .map(
        (p) =>
          `- ${p.title} ($${Number(p.basePriceUsd).toFixed(2)}, boutique ${p.store.storeName}${p.store.isCertified ? ' [Certifiée]' : ''}, catégorie ${p.category?.name || 'Générale'})`,
      )
      .join('\n');

    const routesList = transportSettings
      .map((setting) => {
        const val = (setting.value as any) ?? {};
        if (!val.isTransportAgency) return '';
        const storeId = setting.key.replace('store_transport:', '');
        const storeName = storeNameById.get(storeId) || 'Agence Transport RDC';
        const routes = Array.isArray(val.transportDestinations) ? (val.transportDestinations as any[]) : [];
        const formatted = routes
          .slice(0, 4)
          .map((r) => `${r.originCity} -> ${r.destinationCity} (${r.vehicleMode || 'Fret'}, $${r.basePriceUsd ?? 0})`)
          .join(' | ');
        return `- ${storeName}: ${formatted || 'Trajets nationaux sur devis'}`;
      })
      .filter(Boolean)
      .join('\n');

    return [
      `Plateforme : ZandoGo (siège à Goma, Nord-Kivu — opérationnelle dans toute la RDC et environs).`,
      `Paiements acceptés : Vodacom M-Pesa, Airtel Money, Orange Money, MTN MoMo, Carte Visa/Mastercard et paiement à la livraison.`,
      `Frais de transaction paiement : ${pricing.paymentTransactionFeePercent}% affichés exactement avant paiement ; frais de retrait vendeur côté plateforme : 0%.`,
      `Règles financières : compte à rebours séquestre 48h démarrant dès le paiement (ou retrait immédiat si autorisé par le Super Admin). Les livres PDF envoient le lien de téléchargement immédiatement après paiement. Les services de transport sont facturés au km ou par trajet.`,
      `Tarifs vendeurs actuels : boutique ${pricing.storeCreationFeeUsd}$, module physique ${pricing.servicePhysicalFeeUsd}$, module livre PDF ${pricing.serviceDigitalFeeUsd}$, module service/transport ${pricing.servicePrestationFeeUsd}$, certification ${pricing.certificationMonthlyFeeUsd}$/mois, pub carrousel ${pricing.adProCarouselMonthlyFeeUsd}$/mois.`,
      `Catégories actives : ${catList || 'Électronique, Mode, Livres PDF, Transport & Fret'}.`,
      prodList ? `Exemples d'offres en catalogue :\n${prodList}` : '',
      routesList ? `Agences de transport enregistrées :\n${routesList}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  async chat(dto: AssistantChatDto, userId?: string) {
    const context = await this.buildMarketplaceContext();
    const roleContext = dto.roleContext || 'CLIENT';
    const roleHint =
      roleContext === 'ADMIN'
        ? "L'utilisateur est un Administrateur / Super Admin ZandoGo : réponds de manière synthétique, opérationnelle et orientée contrôle (tarifs, litiges, séquestre, retraits)."
        : roleContext === 'VENDOR'
        ? "L'utilisateur est un Vendeur / Agence de Transport ZandoGo : aide-le à vendre plus (fiches produits, variantes, paliers de prix, livraison, retraits 48h/immédiats)."
        : "L'utilisateur est un Client / Visiteur : aide-le à trouver des produits, livres PDF ou agences de transport en RDC, et explique clairement le paiement Mobile Money / Carte et la protection acheteur.";

    const languageDirective = buildLanguageInstruction(dto.language);
    const systemInstruction = [
      'Tu es l’Assistant officiel de ZandoGo (place de marché de Goma, Nord-Kivu, et de toute la RDC).',
      `${languageDirective} (maximum 180 mots sauf demande de détail).`,
      'RÈGLE STRICTE : Ne mentionne JAMAIS de noms techniques internes d’agrégateur tiers ; cite uniquement Airtel Money, Vodacom M-Pesa, Orange Money, MTN MoMo et Visa/Mastercard.',
      'Ne valide jamais un paiement ni un déblocage de fonds : indique seulement la procédure réelle dans l’application.',
      roleHint,
      `Contexte temps réel de la plateforme :\n${context}`,
    ].join('\n\n');

    let history = (dto.history || []).slice(-8).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    let sessionId: string | null = null;
    if (userId) {
      try {
        let session = await this.prisma.assistantSession.findFirst({
          where: { userId, roleContext },
          orderBy: { updatedAt: 'desc' },
        });
        if (!session) {
          session = await this.prisma.assistantSession.create({
            data: {
              userId,
              roleContext,
              title: dto.message.trim().slice(0, 80),
            },
          });
        }
        sessionId = session.id;
        if (history.length === 0) {
          const savedMsgs = await this.prisma.assistantMessage.findMany({
            where: { sessionId: session.id },
            orderBy: { createdAt: 'desc' },
            take: 8,
          });
          history = savedMsgs
            .reverse()
            .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
        }
      } catch (err: any) {
        this.logger.warn(`Chargement session assistant ignoré: ${err?.message || err}`);
      }
    }

    const result = await this.executeHybridText(
      systemInstruction,
      [...history, { role: 'user', content: dto.message }],
      dto.preferredModel,
    );

    if (userId && sessionId) {
      try {
        await this.prisma.$transaction([
          this.prisma.assistantMessage.createMany({
            data: [
              {
                sessionId,
                role: 'user',
                content: dto.message.trim(),
              },
              {
                sessionId,
                role: 'assistant',
                content: result.reply,
                engine: result.engine,
                model: result.model,
              },
            ],
          }),
          this.prisma.assistantSession.update({
            where: { id: sessionId },
            data: { updatedAt: new Date() },
          }),
        ]);
      } catch (err: any) {
        this.logger.warn(`Sauvegarde message assistant ignorée: ${err?.message || err}`);
      }
    }

    return {
      reply: result.reply,
      persisted: Boolean(userId && sessionId),
    };
  }

  async getHistory(userId: string, roleContext = 'CLIENT') {
    const normalizedRole = ['CLIENT', 'VENDOR', 'ADMIN'].includes(roleContext) ? roleContext : 'CLIENT';
    const session = await this.prisma.assistantSession.findFirst({
      where: { userId, roleContext: normalizedRole },
      orderBy: { updatedAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 60,
        },
      },
    });

    if (!session) {
      return { sessionId: null, roleContext: normalizedRole, messages: [] };
    }

    return {
      sessionId: session.id,
      roleContext: normalizedRole,
      messages: session.messages.map((m) => ({
        id: m.id,
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
        createdAt: m.createdAt,
      })),
    };
  }

  async clearHistory(userId: string, roleContext = 'CLIENT') {
    const normalizedRole = ['CLIENT', 'VENDOR', 'ADMIN'].includes(roleContext) ? roleContext : 'CLIENT';
    await this.prisma.assistantSession.deleteMany({
      where: { userId, roleContext: normalizedRole },
    });
    return { cleared: true, roleContext: normalizedRole };
  }

  async generateProductDescription(dto: GenerateProductDescriptionDto) {
    const typeLabel =
      dto.productType === 'DIGITAL'
        ? 'Livre ou Document Numérique PDF (téléchargement instantané après paiement)'
        : dto.productType === 'SERVICE'
        ? 'Prestation de service ou Transport / Fret national en RDC (tarification au km ou trajet)'
        : 'Produit physique livré en RDC et environs';

    const systemInstruction = [
      'Tu es un expert e-commerce spécialisé sur le marché congolais (RDC : Goma, Kinshasa, Lubumbashi, Bukavu, Kisangani).',
      'Rédige une description commerciale claire, rassurante et structurée en français (80 à 140 mots, avec 3 à 4 points forts à puces).',
      'Ne mets pas de balises HTML, pas de promesses mensongères, et retourne uniquement le texte prêt à coller dans la fiche produit.',
    ].join(' ');

    const prompt = [
      `Rédige la description commerciale pour cette offre ZandoGo :`,
      `- Titre : ${dto.title}`,
      `- Type : ${typeLabel}`,
      dto.categoryName ? `- Catégorie : ${dto.categoryName}` : '',
      dto.audience ? `- Public cible : ${dto.audience}` : '',
      dto.pricingUnit ? `- Unité de vente : ${dto.pricingUnit}` : '',
      dto.basePriceUsd ? `- Prix indicatif : $${dto.basePriceUsd} USD` : '',
      dto.city ? `- Ville d'origine : ${dto.city}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const result = await this.executeHybridText(
      systemInstruction,
      [{ role: 'user', content: prompt }],
      dto.preferredModel,
    );

    return {
      description: result.reply,
    };
  }

  async analyzeDispute(disputeId: string, preferredModel?: string) {
    const dispute = await this.prisma.dispute.findUnique({
      where: { id: disputeId },
      include: {
        raisedBy: { select: { fullName: true, email: true } },
        order: {
          include: {
            subOrders: {
              include: {
                store: { select: { storeName: true, payoutBlocked: true } },
              },
            },
          },
        },
        messages: { orderBy: { sentAt: 'asc' }, take: 15 },
      },
    });
    if (!dispute) {
      throw new NotFoundException('Litige introuvable');
    }

    const storeNames = dispute.order.subOrders.map((s) => s.store.storeName).join(', ');
    const messagesText = dispute.messages.map((m) => `- ${m.content}`).join('\n') || 'Aucun message complémentaire.';

    const status = await this.getStatus(preferredModel);
    if (!status.available || !status.activeModel) {
      throw new ServiceUnavailableException(
        "L’analyse est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    const dossierPrompt = [
      `Analyse ce litige ZandoGo pour aider le Super Admin à rendre sa décision finale (l'humain tranche toujours) :`,
      `- Commande : ${dispute.order.orderNumber}`,
      `- Montant sous séquestre : ${dispute.order.total} ${dispute.order.currency}`,
      `- Acheteur : ${dispute.raisedBy.fullName}`,
      `- Boutique(s) : ${storeNames || 'Boutique vendeur'}`,
      `- Catégorie : ${dispute.reasonCategory} | Sévérité : ${dispute.severity} | Retraits gelés : ${dispute.payoutFrozen ? 'OUI' : 'NON'}`,
      `- Description : ${dispute.description}`,
      `- Échanges :\n${messagesText}`,
    ].join('\n');

    if (status.activeEngine === 'gemini' && this.aiClient) {
      try {
        const res = await this.aiClient.models.generateContent({
          model: CLOUD_MODEL,
          contents: dossierPrompt,
          config: {
            systemInstruction:
              "Tu es conseiller d'arbitrage neutre pour ZandoGo. Fournis un résumé objectif, une recommandation parmi RESOLVED_REFUND, RESOLVED_RELEASE ou RESOLVED_PARTIAL, et un projet de note officielle en français.",
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summary: { type: Type.STRING },
                recommendedDecision: {
                  type: Type.STRING,
                  enum: ['RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_PARTIAL'],
                },
                recommendedFreezePayout: { type: Type.BOOLEAN },
                draftResolutionNote: { type: Type.STRING },
              },
              required: [
                'summary',
                'recommendedDecision',
                'recommendedFreezePayout',
                'draftResolutionNote',
              ],
            },
          },
        });
        const parsed = JSON.parse((res.text || '{}').trim());
        return {
          ...parsed,
          engine: 'gemini' as ActiveAiEngine,
          model: CLOUD_MODEL,
        };
      } catch (err: any) {
        this.logger.warn(`Analyse litige Gemini échouée: ${err?.message}`);
        throw new BadGatewayException("Impossible d’analyser ce litige pour le moment.");
      }
    }

    const systemInstruction =
      "Tu es conseiller d'arbitrage neutre. Réponds STRICTEMENT en JSON valide avec les clés: summary (string), recommendedDecision ('RESOLVED_REFUND' | 'RESOLVED_RELEASE' | 'RESOLVED_PARTIAL'), recommendedFreezePayout (boolean), draftResolutionNote (string en français).";
    const localOut = await this.executeHybridText(
      systemInstruction,
      [{ role: 'user', content: dossierPrompt }],
      preferredModel,
    );

    const jsonMatch = localOut.reply.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        return {
          summary: String(parsed.summary || localOut.reply),
          recommendedDecision: ['RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_PARTIAL'].includes(
            parsed.recommendedDecision,
          )
            ? parsed.recommendedDecision
            : 'RESOLVED_PARTIAL',
          recommendedFreezePayout: Boolean(parsed.recommendedFreezePayout),
          draftResolutionNote: String(parsed.draftResolutionNote || parsed.summary || localOut.reply),
          engine: localOut.engine,
          model: localOut.model,
        };
      } catch {
        // fallback cleanly to structured wrapping of real model output
      }
    }

    return {
      summary: localOut.reply,
      recommendedDecision: dispute.severity === 'HIGH' ? 'RESOLVED_REFUND' : 'RESOLVED_PARTIAL',
      recommendedFreezePayout: dispute.severity === 'HIGH',
      draftResolutionNote: localOut.reply.slice(0, 280),
      engine: localOut.engine,
      model: localOut.model,
    };
  }

  async smartSearch(dto: SmartSearchDto) {
    const [categories, products] = await Promise.all([
      this.prisma.category.findMany({
        take: 30,
        orderBy: { name: 'asc' },
        select: { id: true, name: true },
      }),
      this.prisma.product.findMany({
        where: { status: 'ACTIVE' },
        take: 25,
        orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
        select: { title: true, basePriceUsd: true, categoryId: true },
      }),
    ]);

    const status = await this.getStatus(dto.preferredModel);
    if (!status.available || !status.activeModel) {
      throw new ServiceUnavailableException(
        "L'assistant est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    const validCategoryIds = new Set(categories.map((c) => c.id));
    const catCatalog = categories.map((c) => `${c.id} => ${c.name}`).join('\n');
    const prodCatalog = products
      .map((p) => `- ${p.title} ($${Number(p.basePriceUsd).toFixed(2)})`)
      .join('\n');

    const prompt = [
      `Requête visiteur en langage naturel : "${dto.query}"`,
      `Catégories disponibles (ID => Nom) :\n${catCatalog || 'Aucune'}`,
      `Exemples d'offres :\n${prodCatalog || 'Catalogue général'}`,
      `Extrais les filtres adaptés pour ZandoGo.`,
      `Règles : searchQuery doit contenir uniquement 0 à 3 mots-clés essentiels pour le filtre texte (ou "" si le filtre par type/catégorie/prix suffit) ; maxPriceUsd est un nombre positif si un budget maximum est mentionné, sinon null ; transportOnly = true uniquement si la recherche porte sur un transporteur, déménagement, colis ou trajet.`,
    ].join('\n\n');

    const sanitize = (raw: any) => {
      const productType = ['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'].includes(raw?.productType)
        ? raw.productType
        : 'ALL';
      const audience = ['ALL', 'WOMEN', 'MEN', 'PRO'].includes(raw?.audience) ? raw.audience : 'ALL';
      const rawCat = typeof raw?.categoryId === 'string' ? raw.categoryId : 'ALL';
      const categoryId = rawCat !== 'ALL' && validCategoryIds.has(rawCat) ? rawCat : 'ALL';
      const maxPriceNum =
        raw?.maxPriceUsd !== null && raw?.maxPriceUsd !== undefined && Number(raw.maxPriceUsd) > 0
          ? Number(raw.maxPriceUsd)
          : null;
      return {
        searchQuery: typeof raw?.searchQuery === 'string' ? raw.searchQuery.trim().slice(0, 80) : '',
        productType,
        audience,
        maxPriceUsd: maxPriceNum,
        transportOnly: Boolean(raw?.transportOnly),
        categoryId,
        explanation:
          typeof raw?.explanation === 'string' && raw.explanation.trim()
            ? raw.explanation.trim()
            : 'Filtres intelligents appliqués à votre recherche.',
      };
    };

    if (status.activeEngine === 'gemini' && this.aiClient) {
      try {
        const res = await this.aiClient.models.generateContent({
          model: CLOUD_MODEL,
          contents: prompt,
          config: {
            systemInstruction:
              'Tu es le moteur de recherche sémantique ZandoGo. Convertis la requête en filtres catalogue JSON précis et rédige une courte explication en français.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                searchQuery: { type: Type.STRING },
                productType: { type: Type.STRING, enum: ['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'] },
                audience: { type: Type.STRING, enum: ['ALL', 'WOMEN', 'MEN', 'PRO'] },
                maxPriceUsd: { type: Type.NUMBER, nullable: true },
                transportOnly: { type: Type.BOOLEAN },
                categoryId: { type: Type.STRING },
                explanation: { type: Type.STRING },
              },
              required: [
                'searchQuery',
                'productType',
                'audience',
                'transportOnly',
                'categoryId',
                'explanation',
              ],
            },
          },
        });
        const parsed = JSON.parse((res.text || '{}').trim());
        return sanitize(parsed);
      } catch (err: any) {
        this.logger.warn(`Smart search Gemini échouée: ${err?.message}`);
        throw new BadGatewayException("Impossible d’interpréter la recherche pour le moment.");
      }
    }

    const localSys =
      "Tu es le moteur de recherche ZandoGo. Réponds STRICTEMENT en JSON valide sans texte autour avec les clés: searchQuery (string, 0-3 mots), productType ('ALL'|'PHYSICAL'|'DIGITAL'|'SERVICE'), audience ('ALL'|'WOMEN'|'MEN'|'PRO'), maxPriceUsd (number ou null), transportOnly (boolean), categoryId (un ID exact de la liste ou 'ALL'), explanation (courte phrase en français).";
    const localOut = await this.executeHybridText(
      localSys,
      [{ role: 'user', content: prompt }],
      dto.preferredModel,
    );

    const match = localOut.reply.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        return sanitize(parsed);
      } catch {
        // fallback cleanly below
      }
    }

    return sanitize(
      {
        searchQuery: dto.query.trim().split(/\s+/).slice(0, 3).join(' '),
        productType: /pdf|livre|manuel|guide/i.test(dto.query)
          ? 'DIGITAL'
          : /transport|fret|colis|service/i.test(dto.query)
          ? 'SERVICE'
          : 'ALL',
        audience: 'ALL',
        maxPriceUsd: null,
        transportOnly: /transport|agence|fret|livreur/i.test(dto.query),
        categoryId: 'ALL',
        explanation: 'Recherche textuelle appliquée au catalogue ZandoGo.',
      },
    );
  }

  async suggestReply(dto: SuggestReplyDto) {
    const historyLines = (dto.messages || [])
      .slice(-6)
      .map((m) => `- ${m.sender} : ${m.content}`)
      .join('\n');

    const isDelivery = dto.conversationType === 'CUSTOMER_DELIVERY';
    const languageDirective = buildLanguageInstruction(dto.language);
    const systemInstruction = [
      'Tu es un assistant de messagerie commerciale pour ZandoGo (Goma & RDC).',
      `${languageDirective} Rédige une suggestion de réponse courte, polie, naturelle et prête à envoyer (1 à 3 phrases max).`,
      'Ne mets pas de guillemets autour de la réponse, pas de crochets [Nom], et reste pragmatique sur les prix, délais ou points de repère Google Maps.',
    ].join(' ');

    const prompt = [
      `Contexte de la discussion : ${isDelivery ? 'Négociation course / livraison avec coursier' : 'Discussion devis / négociation prix avec vendeur'}`,
      dto.conversationTitle ? `- Interlocuteur : ${dto.conversationTitle}` : '',
      dto.productTitle ? `- Produit / Service : ${dto.productTitle}` : '',
      dto.productPriceUsd ? `- Prix affiché : $${dto.productPriceUsd} USD` : '',
      dto.distanceKm ? `- Distance GPS calculée : ${dto.distanceKm} km` : '',
      isDelivery ? `- Localisation Google Maps partagée : ${dto.hasClientLocation ? 'Oui' : 'Pas encore'}` : '',
      dto.deliveryProposedFeeUsd ? `- Tarif course en discussion : $${dto.deliveryProposedFeeUsd} USD` : '',
      `Derniers messages :\n${historyLines || 'Aucun message précédent.'}`,
      `Propose un message court à envoyer par l'utilisateur.`,
    ]
      .filter(Boolean)
      .join('\n');

    const result = await this.executeHybridText(
      systemInstruction,
      [{ role: 'user', content: prompt }],
      dto.preferredModel,
    );

    const cleaned = result.reply.replace(/^["«\s]+|["»\s]+$/g, '').trim();
    return {
      suggestion: cleaned || result.reply,
    };
  }

  async translateChatMessage(dto: TranslateChatMessageDto): Promise<{
    originalText: string;
    translatedText: string;
    detectedLanguage: string;
    targetLanguage: string;
  }> {
    const rawText = dto.text.trim();
    const targetLanguage = dto.targetLanguage.trim().slice(0, 80);
    const explicitSource = dto.sourceLanguage && dto.sourceLanguage !== 'auto' ? dto.sourceLanguage : null;

    if (explicitSource && explicitSource.toLowerCase() === targetLanguage.toLowerCase()) {
      return {
        originalText: rawText,
        translatedText: rawText,
        detectedLanguage: normalizeAiLanguage(explicitSource),
        targetLanguage,
      };
    }

    const status = await this.getStatus(dto.preferredModel);
    if (!status.available || !status.activeModel) {
      throw new ServiceUnavailableException(
        "La traduction est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    const targetLabel = AI_LANGUAGE_LABELS[targetLanguage as SupportedAiLanguage] || targetLanguage;
    const protectedTokens = extractProtectedTokens(rawText);
    const sourceHint = explicitSource
      ? `Langue source déclarée : ${AI_LANGUAGE_LABELS[explicitSource as SupportedAiLanguage] || explicitSource}.`
      : `Détecte automatiquement la langue source parmi : fr (Français), ln (Lingala de RDC), sw (Kiswahili de RDC), en (English).`;

    const prompt = [
      `Traduis fidèlement ce message de discussion commerciale ZandoGo (RDC) vers ${targetLabel}.`,
      sourceHint,
      protectedTokens.length > 0
        ? `RÈGLE STRICTE : Conserve EXACTEMENT sans aucune modification ces montants/références/liens : ${protectedTokens.join(' | ')}`
        : '',
      `Si le message est déjà rédigé en ${targetLabel}, conserve le sens et corrige juste minimalement ou renvoie-le tel quel avec detectedLanguage="${targetLanguage}".`,
      `Message à traduire :\n"""${rawText}"""`,
    ]
      .filter(Boolean)
      .join('\n\n');

    if (status.activeEngine === 'gemini' && this.aiClient) {
      try {
        const res = await this.aiClient.models.generateContent({
          model: CLOUD_MODEL,
          contents: prompt,
          config: {
            systemInstruction:
              `Tu es un traducteur commercial expert. Traduis vers la langue demandée, quelle qu’elle soit. Sois naturel, poli et fidèle aux prix, quantités et repères.`,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedLanguage: { type: Type.STRING, enum: ['fr', 'ln', 'sw', 'en'] },
                translatedText: { type: Type.STRING },
              },
              required: ['detectedLanguage', 'translatedText'],
            },
          },
        });
        const parsed = JSON.parse((res.text || '{}').trim());
        const detectedLanguage = explicitSource || normalizeAiLanguage(parsed.detectedLanguage || explicitSource);
        const translatedText = String(parsed.translatedText || '').trim();
        if (!translatedText || !isValidTranslationOutput(translatedText, rawText)) {
          throw new BadGatewayException('La traduction générée n’a pas préservé les données du message.');
        }
        return {
          originalText: rawText,
          translatedText,
          detectedLanguage,
          targetLanguage,
        };
      } catch (err: any) {
        if (err instanceof BadGatewayException) throw err;
        this.logger.warn(`Traduction Gemini échouée: ${err?.message || err}`);
        throw new BadGatewayException(
          'La traduction est momentanément indisponible. Réessayez dans quelques instants.',
        );
      }
    }

    const localSys =
      "Tu es un traducteur commercial multilingue. Réponds STRICTEMENT en JSON valide sans texte autour avec les clés exactes: detectedLanguage ('fr'|'ln'|'sw'|'en') et translatedText (string). Traduis vers la langue demandée et conserve strictement les prix, montants, devises, références et URLs.";
    const localOut = await this.executeHybridText(
      localSys,
      [{ role: 'user', content: prompt }],
      dto.preferredModel,
    );

    const jsonMatch = localOut.reply.match(/\{[\s\S]*\}/);
    let detectedLanguage: string = explicitSource || normalizeAiLanguage(explicitSource);
    let translatedText = localOut.reply.replace(/^["«\s]+|["»\s]+$/g, '').trim();

    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.detectedLanguage) {
          detectedLanguage = explicitSource || normalizeAiLanguage(parsed.detectedLanguage);
        }
        if (typeof parsed.translatedText === 'string' && parsed.translatedText.trim()) {
          translatedText = parsed.translatedText.trim();
        }
      } catch {
        // use plain text reply cleanly
      }
    }

    if (!isValidTranslationOutput(translatedText, rawText)) {
      throw new BadGatewayException(
        'La traduction n’a pas pu être vérifiée. Réessayez dans quelques instants.',
      );
    }

    return {
      originalText: rawText,
      translatedText,
      detectedLanguage,
      targetLanguage,
    };
  }

  async translateInterface(dto: TranslateInterfaceDto): Promise<{ translations: string[] }> {
    const texts = dto.texts.slice(0, 40).map((text) => text.trim());
    if (!texts.length) return { translations: [] };
    const result = await this.executeHybridText(
      `Translate each interface string into ${dto.language}. Preserve placeholders, numbers, URLs, punctuation, and the order. Return only a JSON array of strings with exactly ${texts.length} entries. Do not explain.`,
      [{ role: 'user', content: JSON.stringify(texts) }],
    );
    try {
      const match = result.reply.match(/\[[\s\S]*\]/);
      const parsed = match ? JSON.parse(match[0]) : null;
      if (Array.isArray(parsed) && parsed.length === texts.length && parsed.every((item) => typeof item === 'string')) {
        return { translations: parsed.map((item: string, index: number) => item.trim() || texts[index]) };
      }
    } catch {
      // Report a translation failure instead of silently caching the source text as a translation.
    }
    throw new BadGatewayException('La traduction de l’interface est momentanément indisponible.');
  }

  async getAiSettings(): Promise<{
    autoMessagesEnabled: boolean;
    autoMessagesTone: AiMessageTone;
    updatedAt: string;
  }> {
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: 'ai_settings' },
    });
    const raw = (setting?.value as { autoMessagesEnabled?: boolean; autoMessagesTone?: AiMessageTone } | null) ?? {};
    const tone: AiMessageTone =
      raw.autoMessagesTone === 'FORMAL' || raw.autoMessagesTone === 'CONCISE' ? raw.autoMessagesTone : 'WARM';
    return {
      autoMessagesEnabled: raw.autoMessagesEnabled !== false,
      autoMessagesTone: tone,
      updatedAt: setting?.updatedAt?.toISOString() ?? new Date().toISOString(),
    };
  }

  async updateAiSettings(adminId: string, dto: UpdateAiSettingsDto) {
    const current = await this.getAiSettings();
    const nextValue = {
      autoMessagesEnabled:
        dto.autoMessagesEnabled !== undefined ? Boolean(dto.autoMessagesEnabled) : current.autoMessagesEnabled,
      autoMessagesTone: dto.autoMessagesTone ?? current.autoMessagesTone,
    };
    const saved = await this.prisma.platformSetting.upsert({
      where: { key: 'ai_settings' },
      update: { value: nextValue as any, updatedBy: adminId },
      create: { key: 'ai_settings', value: nextValue as any, updatedBy: adminId },
    });
    return {
      ...nextValue,
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  private nextDiversityAngle(): string {
    const angle = DIVERSITY_ANGLES[this.angleCursor % DIVERSITY_ANGLES.length];
    this.angleCursor = (this.angleCursor + 1) % DIVERSITY_ANGLES.length;
    return angle;
  }

  private getRecentPhrasings(key: string): string[] {
    return this.recentPhrasingsByScenario.get(key) ?? [];
  }

  private rememberPhrasing(key: string, text: string, markComposed = false): void {
    const normalized = text.trim();
    if (!normalized) return;
    const list = this.recentPhrasingsByScenario.get(key) ?? [];
    const next = [normalized, ...list.filter((item) => item !== normalized)].slice(0, 8);
    this.recentPhrasingsByScenario.set(key, next);

    if (markComposed) {
      this.alreadyComposedTexts.unshift(normalized);
      if (this.alreadyComposedTexts.length > 80) {
        this.alreadyComposedTexts.length = 80;
      }
    }
  }

  wasRecentlyComposed(text: string): boolean {
    const normalized = text.trim();
    return Boolean(normalized && this.alreadyComposedTexts.includes(normalized));
  }

  private rotateFallbackText(scenario: string, baseText: string): string {
    const matchedPrefix = Object.keys(NOTIFICATION_LEAD_IN_VARIATIONS).find((p) =>
      scenario.toLowerCase().startsWith(p),
    );
    if (!matchedPrefix) return baseText;
    const pool = NOTIFICATION_LEAD_IN_VARIATIONS[matchedPrefix];
    const recent = this.getRecentPhrasings(`${scenario}:fallback`);
    const candidates = pool
      .map((lead) => {
        if (!lead) return baseText;
        if (baseText.toLowerCase().startsWith(lead.trim().toLowerCase())) return baseText;
        const firstLower =
          baseText.length > 1 && /^[A-ZÀ-Ÿ][a-zà-ÿ]/.test(baseText)
            ? baseText[0].toLowerCase() + baseText.slice(1)
            : baseText;
        return `${lead}${firstLower}`;
      })
      .filter((item) => item.length <= 260);
    const fresh = candidates.find((c) => !recent.includes(c)) ?? candidates[this.angleCursor % candidates.length] ?? baseText;
    this.angleCursor = (this.angleCursor + 1) % DIVERSITY_ANGLES.length;
    this.rememberPhrasing(`${scenario}:fallback`, fresh, false);
    return fresh;
  }

  /**
   * Rédige un message automatique personnalisé (notification in-app ou SMS court)
   * avec rotation d'angle rédactionnel + mémoire anti-répétition pour promouvoir la
   * diversité, tout en verrouillant les données critiques (montants, références, liens).
   */
  async composeContextualMessage(params: ComposeContextualMessageParams): Promise<{
    text: string;
    personalized: boolean;
    engine: ActiveAiEngine;
    model: string | null;
  }> {
    const startedAt = Date.now();
    const maxChars = params.channel === 'sms' ? 155 : 260;
    const requiredTokens = (params.requiredTokens || [])
      .map((t) => String(t || '').trim())
      .filter(Boolean);
    const historyKey = `${params.scenario}:${params.channel}`;

    const recordLog = (out: {
      text: string;
      personalized: boolean;
      engine: ActiveAiEngine;
      model: string | null;
    }) => {
      this.rememberPhrasing(historyKey, out.text, true);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      void this.prisma.aiMessageLog
        .create({
          data: {
            scenario: params.scenario,
            channel: params.channel,
            recipientRole: params.recipientRole,
            recipientName: params.recipientName || null,
            personalized: out.personalized,
            engine: out.engine,
            model: out.model,
            finalText: out.text,
            latencyMs,
          },
        })
        .catch(() => {});
      return out;
    };

    try {
      const aiSettings = await this.getAiSettings().catch(() => ({
        autoMessagesEnabled: true,
        autoMessagesTone: 'WARM' as AiMessageTone,
      }));
      if (!aiSettings.autoMessagesEnabled) {
        return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
      }

      const status = await this.getStatus();
      if (!status.available || !status.activeModel) {
        return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
      }

      const roleLabel =
        params.recipientRole === 'VENDOR'
          ? 'Vendeur / Agence partenaire'
          : params.recipientRole === 'DELIVERY'
          ? 'Coursier / Livreur'
          : 'Client';

      const factLines = Object.entries(params.facts)
        .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
        .map(([k, v]) => `- ${k} : ${v}`)
        .join('\n');

      const angle = this.nextDiversityAngle();
      const recentPhrasings = this.getRecentPhrasings(historyKey).slice(0, 4);

      const systemInstruction = [
        'Tu rédiges des messages automatiques variés et naturels pour ZandoGo (Goma & RDC).',
        buildToneInstruction(aiSettings.autoMessagesTone),
        `Angle de formulation obligatoire pour ce message : ${angle}.`,
        'Varie les formulations et évite de réutiliser exactement les mêmes phrases d’accroche à chaque envoi.',
        params.channel === 'sms'
          ? `Format SMS STRICT : MAXIMUM ${maxChars} caractères, une seule phrase directe, sans emojis ni sauts de ligne.`
          : `Format notification : MAXIMUM ${maxChars} caractères, 1 à 2 phrases claires et bienveillantes.`,
        'RÈGLE STRICTE : Recopie EXACTEMENT mot pour mot chaque valeur obligatoire listée ci-dessous sans modifier les montants, références, numéros de commande ou liens. N’invente jamais d’autres chiffres.',
        'RÈGLE STRICTE : Ne mentionne jamais aucun nom technique d’agrégateur tiers.',
      ].join(' ');

      const prompt = [
        `Scénario : ${params.scenario}`,
        `Destinataire : ${roleLabel}${params.recipientName ? ` (${params.recipientName})` : ''}`,
        `Faits vérifiés :\n${factLines}`,
        requiredTokens.length > 0
          ? `Valeurs OBLIGATOIRES à conserver à l'identique dans le texte : ${requiredTokens.join(' | ')}`
          : '',
        recentPhrasings.length > 0
          ? `Tournures récentes à NE PAS répéter (propose une formulation différente) :\n${recentPhrasings.map((t) => `- ${t}`).join('\n')}`
          : '',
        `Sens de référence (ne recopie pas mot pour mot, reformule avec fraîcheur) : ${params.fallbackText}`,
        `Retourne uniquement le message final prêt à envoyer, sans guillemets.`,
      ]
        .filter(Boolean)
        .join('\n');

      const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2600));
      const aiPromise = this.executeHybridText(systemInstruction, [{ role: 'user', content: prompt }]).catch(
        () => null,
      );

      const res = await Promise.race([aiPromise, timeoutPromise]);
      if (!res) {
        return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
      }

      const cleaned = res.reply
        .replace(/^["«\s]+|["»\s]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (isValidContextualMessage(cleaned, params.channel, requiredTokens)) {
        return recordLog({ text: cleaned, personalized: true, engine: res.engine, model: res.model });
      }
    } catch {
      // Fall back cleanly to deterministic template
    }

    return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
  }

  /**
   * Diversifie automatiquement les notifications temps réel transitant par NotificationsGateway
   * (commandes, livraisons, négociations, boutiques, KYC, publicités, litiges...) afin d'éviter
   * des textes identiques à répétition, sans jamais modifier les montants, références ou liens.
   */
  async diversifyNotificationText(params: {
    type: string;
    title: string;
    body: string;
    recipientRole?: 'CLIENT' | 'VENDOR' | 'DELIVERY';
  }): Promise<{
    title: string;
    body: string;
    personalized: boolean;
    engine: ActiveAiEngine;
    model: string | null;
  }> {
    const rawBody = (params.body || '').trim();
    const rawTitle = (params.title || '').trim();
    if (!rawBody || rawBody.length < 18 || params.type === 'admin.broadcast' || this.wasRecentlyComposed(rawBody)) {
      return { title: rawTitle, body: rawBody, personalized: false, engine: 'none', model: null };
    }

    const startedAt = Date.now();
    const historyKey = `notif:${params.type}`;
    const protectedTokens = extractProtectedTokens(rawBody);

    const record = (out: {
      title: string;
      body: string;
      personalized: boolean;
      engine: ActiveAiEngine;
      model: string | null;
    }) => {
      this.rememberPhrasing(historyKey, out.body, false);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      void this.prisma.aiMessageLog
        .create({
          data: {
            scenario: params.type.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 60),
            channel: 'inapp',
            recipientRole: params.recipientRole ?? 'CLIENT',
            recipientName: null,
            personalized: out.personalized,
            engine: out.engine,
            model: out.model,
            finalText: out.body,
            latencyMs,
          },
        })
        .catch(() => {});
      return out;
    };

    try {
      const aiSettings = await this.getAiSettings().catch(() => ({
        autoMessagesEnabled: true,
        autoMessagesTone: 'WARM' as AiMessageTone,
      }));
      if (!aiSettings.autoMessagesEnabled) {
        return { title: rawTitle, body: rawBody, personalized: false, engine: 'none', model: null };
      }

      const status = await this.getStatus();
      if (!status.available || !status.activeModel) {
        return record({
          title: rawTitle,
          body: this.rotateFallbackText(params.type, rawBody),
          personalized: false,
          engine: 'none',
          model: null,
        });
      }

      const angle = this.nextDiversityAngle();
      const recent = this.getRecentPhrasings(historyKey).slice(0, 4);
      const systemInstruction = [
        'Tu reformules des notifications ZandoGo (RDC) pour offrir de la diversité rédactionnelle et éviter les répétitions.',
        buildToneInstruction(aiSettings.autoMessagesTone),
        `Angle choisi : ${angle}.`,
        'Maximum 260 caractères, 1 à 2 phrases naturelles en français.',
        'RÈGLE STRICTE : Conserve EXACTEMENT tous les chiffres, montants, codes, numéros de commande, noms propres et URLs.',
        'Retourne uniquement le corps du message reformulé, sans guillemets.',
      ].join(' ');

      const prompt = [
        `Type d'événement : ${params.type}`,
        `Titre : ${rawTitle}`,
        `Message source : ${rawBody}`,
        protectedTokens.length > 0 ? `Éléments OBLIGATOIRES inchangés : ${protectedTokens.join(' | ')}` : '',
        recent.length > 0 ? `Formulations récentes à éviter :\n${recent.map((r) => `- ${r}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2200));
      const aiPromise = this.executeHybridText(systemInstruction, [{ role: 'user', content: prompt }]).catch(
        () => null,
      );
      const res = await Promise.race([aiPromise, timeoutPromise]);
      if (res) {
        const cleaned = res.reply
          .replace(/^["«\s]+|["»\s]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned && isValidContextualMessage(cleaned, 'inapp', protectedTokens)) {
          return record({
            title: rawTitle,
            body: cleaned,
            personalized: true,
            engine: res.engine,
            model: res.model,
          });
        }
      }
    } catch {
      // Fallback below keeps notifications instant and diverse
    }

    return record({
      title: rawTitle,
      body: this.rotateFallbackText(params.type, rawBody),
      personalized: false,
      engine: 'none',
      model: null,
    });
  }

  /**
   * Génère 1 à 4 variantes distinctes d'annonces pour la diffusion administrateur
   * (tous les vendeurs, tous les clients, tous les livreurs ou toute la plateforme).
   * Utilise l'Interactions API (gemini-helium) quand Gemini est actif, avec repli Ollama local.
   */
  async composeBroadcastDrafts(dto: GenerateBroadcastDraftDto): Promise<{
    variants: Array<{ title: string; body: string; angle: string }>;
    engine: ActiveAiEngine;
    model: string;
  }> {
    const count = Math.min(Math.max(Math.round(dto.variantsCount || 3), 1), 4);
    const audienceLabel =
      dto.audience === 'ALL_VENDORS'
        ? 'tous les vendeurs, boutiques et agences partenaires'
        : dto.audience === 'ALL_CUSTOMERS'
        ? 'tous les clients de l’application'
        : dto.audience === 'ALL_DELIVERY'
        ? 'tous les livreurs et coursiers partenaires'
        : 'tous les utilisateurs (clients, vendeurs et livreurs)';
    const toneDirective =
      BROADCAST_TONE_INSTRUCTIONS[dto.tone || 'WARM'] || BROADCAST_TONE_INSTRUCTIONS.WARM;
    const channelHint =
      dto.channel === 'sms' || dto.channel === 'both'
        ? 'Le texte du corps doit rester court et percutant (maximum 150 caractères, compatible SMS sans saut de ligne).'
        : 'Le titre fait maximum 65 caractères et le corps entre 1 et 3 phrases claires (maximum 280 caractères).';
    const languageDirective = buildLanguageInstruction(dto.language);

    const status = await this.getStatus(dto.preferredModel);
    if (!status.available || !status.activeModel) {
      throw new ServiceUnavailableException(
        "L'assistant de rédaction est momentanément indisponible. Réessayez dans quelques instants.",
      );
    }

    const systemInstruction = [
      'Tu es le rédacteur en chef des communications de la plateforme ZandoGo (Goma & RDC).',
      languageDirective,
      toneDirective,
      channelHint,
      `Tu dois créer exactement ${count} variantes VRAIMENT DIFFÉRENTES (accroches, structure, angle et vocabulaire variés) pour éviter les messages répétitifs.`,
      'N’invente jamais de fausses promotions, dates ou montants non mentionnés dans le sujet. Garde un ton respectueux, crédible et adapté à la RDC.',
    ].join(' ');

    const userPrompt = [
      `Audience cible : ${audienceLabel}`,
      `Sujet / idée de l'administrateur : ${dto.topic.trim()}`,
      `Génère exactement ${count} propositions variées avec un champ "angle" (ex. "Direct & utile", "Chaleureux & humain", "Motivant & concret"), un "title" et un "body".`,
    ].join('\n');

    if (status.activeEngine === 'gemini' && this.aiClient) {
      try {
        const interaction = await this.aiClient.interactions.create({
          model: INTERACTIONS_MODEL,
          system_instruction: systemInstruction,
          input: userPrompt,
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                variants: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      angle: { type: 'string' },
                      title: { type: 'string' },
                      body: { type: 'string' },
                    },
                    required: ['angle', 'title', 'body'],
                  },
                },
              },
              required: ['variants'],
            },
          },
        });
        const rawText = (interaction.output_text || '').trim();
        const parsed = JSON.parse(rawText || '{}') as {
          variants?: Array<{ angle?: string; title?: string; body?: string }>;
        };
        const variants = (parsed.variants || [])
          .map((v, idx) => ({
            angle: String(v.angle || `Variante ${idx + 1}`).trim().slice(0, 60),
            title: String(v.title || '').trim().slice(0, 120),
            body: String(v.body || '').trim().slice(0, 600),
          }))
          .filter((v) => v.title && v.body)
          .slice(0, count);

        if (!variants.length) {
          throw new BadGatewayException("L'IA n'a pas renvoyé de variantes exploitables.");
        }
        return { variants, engine: 'gemini', model: INTERACTIONS_MODEL };
      } catch (err: any) {
        if (err instanceof BadGatewayException) throw err;
        this.logger.warn(`Interactions API broadcast-draft échouée: ${err?.message || err}`);
        if (err?.status === 403 || err?.status === 400) {
          throw new ServiceUnavailableException(
            "L'assistant de rédaction est momentanément indisponible. Réessayez dans quelques instants.",
          );
        }
        if (err?.status === 429) {
          throw new ServiceUnavailableException(
            "L'assistant reçoit beaucoup de demandes. Réessayez dans un instant.",
          );
        }
        throw new BadGatewayException("Impossible de générer les variantes pour le moment.");
      }
    }

    const localSys = `${systemInstruction} Réponds STRICTEMENT en JSON valide sans texte autour avec la structure {"variants":[{"angle":"...","title":"...","body":"..."}]}.`;
    const localOut = await this.executeHybridText(
      localSys,
      [{ role: 'user', content: userPrompt }],
      dto.preferredModel,
    );
    const jsonMatch = localOut.reply.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new BadGatewayException('Impossible de préparer les variantes pour le moment. Réessayez.');
    }
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        variants?: Array<{ angle?: string; title?: string; body?: string }>;
      };
      const variants = (parsed.variants || [])
        .map((v, idx) => ({
          angle: String(v.angle || `Variante ${idx + 1}`).trim().slice(0, 60),
          title: String(v.title || '').trim().slice(0, 120),
          body: String(v.body || '').trim().slice(0, 600),
        }))
        .filter((v) => v.title && v.body)
        .slice(0, count);
      if (!variants.length) {
        throw new BadGatewayException("Aucune variante n'a pu être générée. Réessayez avec un autre sujet.");
      }
      return { variants, engine: localOut.engine, model: localOut.model };
    } catch (err) {
      if (err instanceof BadGatewayException) throw err;
      throw new BadGatewayException("Format de variantes IA invalide. Réessayez.");
    }
  }

  async sendContextualSms(
    params: Omit<ComposeContextualMessageParams, 'channel'> & {
      to: string;
      notificationKey: SmsNotificationKey;
    },
  ) {
    try {
      if (!(await this.sms.isNotificationEnabled(params.notificationKey))) {
        return {
          sent: false,
          provider: 'AFRICASTALKING' as const,
          recipient: params.to,
          status: 'SKIPPED_DISABLED',
        };
      }

      const { to, notificationKey, ...messageParams } = params;
      const composed = await this.composeContextualMessage({
        ...messageParams,
        channel: 'sms',
      });
      return await this.sms.sendSms(to, composed.text, { notificationKey });
    } catch (err) {
      this.logger.warn(`Envoi SMS automatique ${params.notificationKey} interrompu (${String(err)}).`);
      return {
        sent: false,
        provider: 'AFRICASTALKING' as const,
        recipient: params.to,
        status: 'FAILED_DISPATCH',
      };
    }
  }

  async getMessageLogs(filters?: { scenario?: string; channel?: string; limit?: number }) {
    const where: { scenario?: string; channel?: string } = {};
    if (filters?.scenario && filters.scenario !== 'ALL') {
      where.scenario = filters.scenario;
    }
    if (filters?.channel && filters.channel !== 'ALL') {
      where.channel = filters.channel;
    }

    const take = Math.min(Math.max(filters?.limit || 80, 10), 200);
    const [items, total, personalizedCount, avgAgg] = await Promise.all([
      this.prisma.aiMessageLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
      }),
      this.prisma.aiMessageLog.count({ where }),
      this.prisma.aiMessageLog.count({ where: { ...where, personalized: true } }),
      this.prisma.aiMessageLog.aggregate({
        where,
        _avg: { latencyMs: true },
      }),
    ]);

    return {
      items,
      stats: {
        total,
        personalizedCount,
        fallbackCount: Math.max(0, total - personalizedCount),
        personalizationRate: total > 0 ? Math.round((personalizedCount / total) * 100) : 0,
        avgLatencyMs: Math.round(avgAgg._avg.latencyMs || 0),
      },
    };
  }
}
