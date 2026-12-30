import { api, isRealApiMode } from './api';
import { dataUrlToFile, uploadFile } from './upload';

export interface PendingDeliveryProof {
  deliveryId: string;
  orderNumber: string;
  proofType: 'PHOTO' | 'SIGNATURE' | 'OTP_CODE';
  fileUrl?: string;
  otpValue?: string;
  lat: number;
  lng: number;
  queuedAt: string;
  attempts: number;
}

const STORAGE_KEY = 'zandogo_pending_delivery_proofs_v1';

function readQueue(): PendingDeliveryProof[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeQueue(items: PendingDeliveryProof[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

export function isNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { response?: unknown; code?: string; message?: string };
  if (candidate.response) return false;
  return (
    candidate.code === 'ERR_NETWORK' ||
    candidate.code === 'ECONNABORTED' ||
    /network error|failed to fetch|offline/i.test(candidate.message || '')
  );
}

export function getQueuedDeliveryProof(deliveryId: string): PendingDeliveryProof | undefined {
  return readQueue().find((item) => item.deliveryId === deliveryId);
}

export function listQueuedDeliveryProofs(): PendingDeliveryProof[] {
  return readQueue();
}

export function enqueueDeliveryProof(entry: Omit<PendingDeliveryProof, 'queuedAt' | 'attempts'>): boolean {
  const queue = readQueue().filter((item) => item.deliveryId !== entry.deliveryId);
  queue.push({ ...entry, queuedAt: new Date().toISOString(), attempts: 0 });
  return writeQueue(queue);
}

export function removeQueuedDeliveryProof(deliveryId: string): void {
  const next = readQueue().filter((item) => item.deliveryId !== deliveryId);
  writeQueue(next);
}

export async function flushSingleDeliveryProof(item: PendingDeliveryProof): Promise<'synced' | 'retry' | 'dropped'> {
  try {
    let submittedFileUrl = item.proofType === 'OTP_CODE' ? undefined : item.fileUrl;
    if (item.proofType !== 'OTP_CODE' && isRealApiMode && item.fileUrl?.startsWith('data:')) {
      submittedFileUrl = await uploadFile(
        dataUrlToFile(item.fileUrl, `preuve-${item.deliveryId.slice(0, 8)}`),
        'DELIVERY_PROOF',
      );
    }
    await api.post(`/delivery/deliveries/${item.deliveryId}/complete`, {
      proofType: item.proofType,
      fileUrl: submittedFileUrl,
      otpValue: item.proofType === 'OTP_CODE' ? item.otpValue : undefined,
      lat: item.lat,
      lng: item.lng,
    });
    removeQueuedDeliveryProof(item.deliveryId);
    return 'synced';
  } catch (err) {
    if (isNetworkError(err)) {
      const queue = readQueue().map((q) =>
        q.deliveryId === item.deliveryId ? { ...q, attempts: q.attempts + 1 } : q,
      );
      writeQueue(queue);
      return 'retry';
    }
    // HTTP 4xx (ex: déjà livrée, code OTP invalide/expiré) -> retirer de la file pour ne pas boucler
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status && status >= 400 && status < 500) {
      removeQueuedDeliveryProof(item.deliveryId);
      return 'dropped';
    }
    return 'retry';
  }
}

export async function flushDeliveryProofQueue(): Promise<{ synced: number; remaining: number }> {
  const items = readQueue();
  if (items.length === 0) return { synced: 0, remaining: 0 };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { synced: 0, remaining: items.length };
  }
  let synced = 0;
  for (const item of items) {
    const outcome = await flushSingleDeliveryProof(item);
    if (outcome === 'synced') synced += 1;
  }
  return { synced, remaining: readQueue().length };
}
