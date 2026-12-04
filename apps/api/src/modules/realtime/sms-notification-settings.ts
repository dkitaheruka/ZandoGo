export const SMS_NOTIFICATION_CASES = {
  ACCOUNT_VERIFICATION_CLIENT: {
    label: 'Vérification de compte',
    recipientRole: 'CLIENT',
    description: 'Code OTP lors de la création du compte.',
  },
  PASSWORD_RESET_CLIENT: {
    label: 'Réinitialisation du mot de passe',
    recipientRole: 'CLIENT',
    description: 'Code OTP de réinitialisation envoyé au téléphone du compte.',
  },
  ORDER_CASH_CONFIRMED_CLIENT: {
    label: 'Commande avec paiement à la livraison',
    recipientRole: 'CLIENT',
    description: 'Confirmation de commande et rappel du paiement en espèces.',
  },
  ORDER_CASH_CONFIRMED_VENDOR: {
    label: 'Nouvelle commande à encaisser à la livraison',
    recipientRole: 'VENDOR',
    description: 'Commande créée en paiement à la livraison.',
  },
  ORDER_PAID_VENDOR: {
    label: 'Commande payée',
    recipientRole: 'VENDOR',
    description: 'Confirmation de paiement d’une commande attribuée à la boutique.',
  },
  PAYMENT_SUCCESS_CLIENT: {
    label: 'Paiement réussi',
    recipientRole: 'CLIENT',
    description: 'Confirmation d’un paiement Mobile Money ou carte.',
  },
  PAYMENT_FAILED_CLIENT: {
    label: 'Paiement échoué',
    recipientRole: 'CLIENT',
    description: 'Information lorsque le paiement d’une commande échoue.',
  },
  VENDOR_ORDER_CREDITED_VENDOR: {
    label: 'Crédit vendeur lié à une commande',
    recipientRole: 'VENDOR',
    description: 'Montant et disponibilité du crédit vendeur après paiement ou livraison.',
  },
  DELIVERY_FEE_CREDITED_DELIVERY: {
    label: 'Crédit du livreur',
    recipientRole: 'DELIVERY',
    description: 'Confirmation du tarif de livraison ajouté au portefeuille du livreur.',
  },
  CASH_PAYMENT_CONFIRMED_CLIENT: {
    label: 'Espèces encaissées',
    recipientRole: 'CLIENT',
    description: 'Confirmation du paiement à la livraison enregistré par le livreur.',
  },
  CASH_PAYMENT_CONFIRMED_VENDOR: {
    label: 'Paiement en espèces encaissé',
    recipientRole: 'VENDOR',
    description: 'Confirmation de l’encaissement du paiement à la livraison.',
  },
  CASH_PAYMENT_CONFIRMED_DELIVERY: {
    label: 'Espèces remises',
    recipientRole: 'DELIVERY',
    description: 'Confirmation de l’encaissement enregistré pour la course.',
  },
  DELIVERY_OTP_CLIENT: {
    label: 'Code secret de remise',
    recipientRole: 'CLIENT',
    description: 'Code à usage unique transmis au client pour confirmer la remise.',
  },
  DELIVERY_ASSIGNED_VENDOR: {
    label: 'Livreur attribué',
    recipientRole: 'VENDOR',
    description: 'Confirmation de l’attribution d’un livreur à une commande.',
  },
  DELIVERY_ASSIGNED_DELIVERY: {
    label: 'Course attribuée',
    recipientRole: 'DELIVERY',
    description: 'Détails de la nouvelle course attribuée au livreur.',
  },
  DELIVERY_FEE_PROPOSED_CLIENT: {
    label: 'Supplément de livraison à approuver',
    recipientRole: 'CLIENT',
    description: 'Montant et action attendus lorsque le livreur propose un supplément.',
  },
  DELIVERY_FEE_PROPOSED_VENDOR: {
    label: 'Supplément de livraison proposé',
    recipientRole: 'VENDOR',
    description: 'Information au vendeur lorsqu’un livreur propose un supplément au client.',
  },
  DELIVERY_FEE_PAID_CLIENT: {
    label: 'Supplément de livraison payé',
    recipientRole: 'CLIENT',
    description: 'Confirmation du paiement du supplément par le client.',
  },
  DELIVERY_FEE_PAID_VENDOR: {
    label: 'Supplément de livraison payé',
    recipientRole: 'VENDOR',
    description: 'Confirmation du prix de livraison approuvé et payé.',
  },
  DELIVERY_FEE_PAID_DELIVERY: {
    label: 'Supplément de livraison payé',
    recipientRole: 'DELIVERY',
    description: 'Confirmation que le tarif convenu peut être appliqué.',
  },
  DELIVERY_FEE_ACCEPTED_VENDOR: {
    label: 'Tarif de livraison convenu',
    recipientRole: 'VENDOR',
    description: 'Tarif final convenu entre le client et le livreur.',
  },
  DELIVERY_FEE_ACCEPTED_DELIVERY: {
    label: 'Tarif de livraison convenu',
    recipientRole: 'DELIVERY',
    description: 'Tarif final convenu pour la course.',
  },
  DELIVERY_FEE_REJECTED_DELIVERY: {
    label: 'Proposition de supplément refusée',
    recipientRole: 'DELIVERY',
    description: 'Information lorsque le client refuse le tarif proposé.',
  },
  DELIVERY_COMPLETED_CLIENT: {
    label: 'Livraison terminée',
    recipientRole: 'CLIENT',
    description: 'Confirmation de remise de la commande.',
  },
  PAYOUT_REQUESTED_VENDOR: {
    label: 'Demande de retrait vendeur',
    recipientRole: 'VENDOR',
    description: 'Accusé de réception du retrait du vendeur.',
  },
  PAYOUT_REQUESTED_DELIVERY: {
    label: 'Demande de retrait livreur',
    recipientRole: 'DELIVERY',
    description: 'Accusé de réception du retrait du livreur.',
  },
  PAYOUT_STATUS_VENDOR: {
    label: 'Statut de retrait vendeur',
    recipientRole: 'VENDOR',
    description: 'Retrait vendeur approuvé, payé ou rejeté.',
  },
  PAYOUT_STATUS_DELIVERY: {
    label: 'Statut de retrait livreur',
    recipientRole: 'DELIVERY',
    description: 'Retrait livreur approuvé, payé ou rejeté.',
  },
  DISPUTE_RESOLVED_CLIENT: {
    label: 'Résolution de litige — client',
    recipientRole: 'CLIENT',
    description: 'Décision et éventuel remboursement liés à la commande.',
  },
  DISPUTE_RESOLVED_VENDOR: {
    label: 'Résolution de litige — vendeur',
    recipientRole: 'VENDOR',
    description: 'Décision et impact éventuel sur les fonds vendeur.',
  },
  STORE_REQUEST_CREATED_VENDOR: {
    label: 'Demande de boutique',
    recipientRole: 'VENDOR',
    description: 'Demande reçue et état du paiement de création.',
  },
} as const;

export type SmsNotificationKey = keyof typeof SMS_NOTIFICATION_CASES;
export type SmsNotificationSettings = Record<SmsNotificationKey, boolean>;

export interface SmsNotificationSettingsResponse {
  settings: SmsNotificationSettings;
  cases: Array<{
    key: SmsNotificationKey;
    enabled: boolean;
    label: string;
    recipientRole: string;
    description: string;
  }>;
  updatedAt: string;
}

export function defaultSmsNotificationSettings(): SmsNotificationSettings {
  return Object.fromEntries(
    Object.keys(SMS_NOTIFICATION_CASES).map((key) => [key, true]),
  ) as SmsNotificationSettings;
}
