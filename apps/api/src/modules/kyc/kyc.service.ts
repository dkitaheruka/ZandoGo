import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { KycStatus, KycType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { AssistantService } from '../assistant/assistant.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { UploadsService } from '../uploads/uploads.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';

@Injectable()
export class KycService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsGateway,
    private readonly uploads: UploadsService,
    private readonly assistant: AssistantService,
  ) {}

  /**
   * fileKey est la clé renvoyée par POST /uploads/presign : le fichier a déjà été déposé
   * directement dans le bucket PRIVÉ par le navigateur. On vérifie qu'il s'agit bien d'un
   * fichier envoyé par CE compte, sinon on pourrait rattacher le document d'un autre.
   */
  async submitDocument(user: AuthenticatedUser, type: KycType, fileKey: string) {
    this.uploads.assertOwnedKey(user, 'KYC_DOCUMENT', fileKey);

    const pending = await this.prisma.kycDocument.findFirst({
      where: { userId: user.id, type, status: KycStatus.PENDING },
    });
    if (pending) {
      throw new ConflictException('Un document de ce type est déjà en attente de validation');
    }

    const doc = await this.prisma.kycDocument.create({
      data: { userId: user.id, type, fileKey, status: KycStatus.PENDING },
      select: { id: true, type: true, status: true, createdAt: true },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'kyc.submit',
      entityType: 'KycDocument',
      entityId: doc.id,
      afterState: { type },
    });

    await this.notifications.notifyAdmins(
      {
        type: 'kyc.submitted',
        title: `Nouveau dossier KYC à vérifier`,
        body: `Un utilisateur a soumis un document (${type}) en attente de validation.`,
        data: { documentId: doc.id, userId: user.id, type },
      },
      user.id,
    );

    return doc;
  }

  async getMyDocuments(user: AuthenticatedUser) {
    // Sélection explicite : la clé de stockage n'a pas à sortir de l'API
    return this.prisma.kycDocument.findMany({
      where: { userId: user.id },
      select: { id: true, type: true, status: true, createdAt: true },
    });
  }

  async listPending() {
    return this.prisma.kycDocument.findMany({
      where: { status: KycStatus.PENDING },
      select: {
        id: true,
        type: true,
        status: true,
        createdAt: true,
        user: { select: { id: true, fullName: true, email: true, phone: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Consulter une pièce d'identité est une opération sensible : URL signée de 5 minutes,
   * et chaque consultation est journalisée (qui, quel document, de qui). Si la journalisation
   * échoue, l'URL n'est pas renvoyée.
   */
  async getDocumentReadUrl(admin: AuthenticatedUser, documentId: string) {
    const doc = await this.prisma.kycDocument.findUnique({
      where: { id: documentId },
      select: { id: true, fileKey: true, userId: true, type: true },
    });
    if (!doc) throw new NotFoundException('Document introuvable');

    const url = await this.uploads.signedReadUrl(doc.fileKey);

    await this.audit.log({
      actorUserId: admin.id,
      action: 'kyc.view_document',
      entityType: 'KycDocument',
      entityId: documentId,
      afterState: { ownerUserId: doc.userId, type: doc.type },
    });

    const ext = doc.fileKey.split('.').pop()?.toLowerCase();
    const mimeType =
      ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : 'image/jpeg';
    const fileName = `justificatif-${doc.type.toLowerCase()}-${doc.id.slice(0, 8)}.${ext || 'jpg'}`;

    return { url, mimeType, fileName };
  }

  async review(
    admin: AuthenticatedUser,
    documentId: string,
    status: 'APPROVED' | 'REJECTED',
  ) {
    const doc = await this.prisma.kycDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new NotFoundException('Document introuvable');
    if (doc.status !== KycStatus.PENDING) {
      throw new ConflictException('Ce document a déjà été traité');
    }

    const result = await this.prisma.kycDocument.updateMany({
      where: { id: documentId, status: KycStatus.PENDING },
      data: { status, reviewedBy: admin.id, reviewedAt: new Date() },
    });
    if (result.count !== 1) {
      throw new ConflictException('Ce document a déjà été traité');
    }

    const updated = await this.prisma.kycDocument.findUniqueOrThrow({
      where: { id: documentId },
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: 'kyc.review',
      entityType: 'KycDocument',
      entityId: documentId,
      afterState: { status },
    });

    const kycFallback =
      status === KycStatus.APPROVED
        ? `Bravo ! Votre justificatif (${doc.type}) a bien été validé sur ZandoGo.`
        : `Bonjour, votre justificatif (${doc.type}) n’a pas pu être validé pour le moment. Vous pouvez envoyer une photo plus nette depuis votre espace.`;

    const kycMsg = await this.assistant.composeContextualMessage({
      scenario: 'KYC_REVIEWED',
      channel: 'inapp',
      recipientRole: 'VENDOR',
      facts: {
        documentType: doc.type,
        decision: status,
      },
      requiredTokens: [doc.type],
      fallbackText: kycFallback,
    });

    await this.notifications.notifyUser({
      userId: doc.userId,
      type: 'kyc.status_change',
      title: status === KycStatus.APPROVED ? 'Justificatif validé !' : 'Justificatif à renouveler',
      body: kycMsg.text,
      data: { documentId, status },
    });

    return updated;
  }
}
