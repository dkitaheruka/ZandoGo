import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { isAbsolute, relative, resolve, sep } from 'path';
import { RoleName } from '@prisma/client';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { hasValidFileMagicBytes } from '../../common/security-rules';
import { PresignUploadDto, UploadPurpose } from './dto/presign-upload.dto';

const URL_TTL_SECONDS = 300; // 5 minutes : assez pour un envoi, trop court pour être réutilisé
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_SIZE_BYTES = 15 * 1024 * 1024;

export type PrivateUploadFolder = 'kyc' | 'chat' | 'disputes' | 'delivery-proofs' | 'digital-books';
export type PublicUploadFolder = 'products' | 'products-videos';

interface LocalUploadedFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

interface PurposeRule {
  folder: string;
  bucket: 'private' | 'public';
  maxBytes: number;
  /** type MIME autorisé -> extension imposée (jamais celle fournie par le client) */
  types: Record<string, string>;
  roles?: RoleName[]; // si défini, un de ces rôles est requis
}

const RULES: Record<UploadPurpose, PurposeRule> = {
  // Pièces d'identité : espace privé, jamais lisible publiquement
  KYC_DOCUMENT: {
    folder: 'kyc',
    bucket: 'private',
    maxBytes: MAX_IMAGE_SIZE_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' },
  },
  // Images produit : espace public (affichées dans le catalogue). Pas de SVG : il peut contenir du code.
  PRODUCT_IMAGE: {
    folder: 'products',
    bucket: 'public',
    maxBytes: MAX_IMAGE_SIZE_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
    roles: [RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF],
  },
  // Vidéos de présentation produit (max 10s, 15 Mo) : espace public
  PRODUCT_VIDEO: {
    folder: 'products-videos',
    bucket: 'public',
    maxBytes: MAX_VIDEO_SIZE_BYTES,
    types: { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' },
    roles: [RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF],
  },
  // Photos envoyées dans le chat client <-> vendeur : espace privé signé
  CHAT_IMAGE: {
    folder: 'chat',
    bucket: 'private',
    maxBytes: MAX_IMAGE_SIZE_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
  },
  // Preuves photo de litiges acheteur / vendeur : espace privé signé
  DISPUTE_EVIDENCE: {
    folder: 'disputes',
    bucket: 'private',
    maxBytes: MAX_IMAGE_SIZE_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
  },
  // Livres & documents numériques PDF vendus sur la plateforme : espace privé (livrés après paiement)
  DIGITAL_DOCUMENT: {
    folder: 'digital-books',
    bucket: 'private',
    maxBytes: MAX_VIDEO_SIZE_BYTES,
    types: { 'application/pdf': 'pdf' },
    roles: [RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN],
  },
  // Preuves photo de remise colis par le livreur : espace privé signé
  DELIVERY_PROOF: {
    folder: 'delivery-proofs',
    bucket: 'private',
    maxBytes: MAX_IMAGE_SIZE_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
    roles: [RoleName.DELIVERY_AGENT, RoleName.ADMIN, RoleName.SUPER_ADMIN],
  },
};

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

@Injectable()
export class UploadsService {
  private client: S3Client | null = null;
  private readonly localStorageEnabled: boolean;

  // constructor(private readonly config: ConfigService) {
  //   const driver = config.get<string>('UPLOADS_DRIVER') ?? 's3';
  //   if (driver !== 's3' && driver !== 'local') {
  //     throw new Error('UPLOADS_DRIVER must be either "s3" or "local"');
  //   }
  //   if (driver === 'local' && config.get<string>('NODE_ENV') !== 'development') {
  //     throw new Error('Local file storage is only allowed in development');
  //   }
  //   this.localStorageEnabled = driver === 'local';
  // }


  constructor(private readonly config: ConfigService) {
  const driver = config.get<string>('UPLOADS_DRIVER') ?? 's3';

  if (driver !== 's3' && driver !== 'local') {
    throw new Error('UPLOADS_DRIVER must be either "s3" or "local"');
  }
  this.localStorageEnabled = driver === 'local';
  }

  private localStoragePath(): string {
    const configuredPath = this.config.get<string>('UPLOADS_LOCAL_DIR') || 'uploads';
    return isAbsolute(configuredPath)
      ? configuredPath
      : resolve(__dirname, '../../../', configuredPath);
  }

  /** Créé à la demande : l'application démarre même si le stockage n'est pas encore configuré (dev) */
  private getClient(): S3Client {
    if (this.client) return this.client;

    const accessKeyId = this.config.get<string>('S3_ACCESS_KEY');
    const secretAccessKey = this.config.get<string>('S3_SECRET_KEY');
    if (!accessKeyId || !secretAccessKey) {
      throw new ServiceUnavailableException("Le stockage de fichiers n'est pas configuré");
    }

    this.client = new S3Client({
      region: this.config.get<string>('S3_REGION') ?? 'us-east-1',
      endpoint: this.config.get<string>('S3_ENDPOINT') || undefined,
      forcePathStyle: true, // requis par la plupart des stockages S3-compatibles (B2, Spaces, MinIO)
      credentials: { accessKeyId, secretAccessKey },
    });
    return this.client;
  }

  private bucketFor(kind: 'private' | 'public'): string {
    const name = this.config.get<string>(kind === 'private' ? 'S3_PRIVATE_BUCKET' : 'S3_PUBLIC_BUCKET');
    if (!name) throw new ServiceUnavailableException("Le stockage de fichiers n'est pas configuré");
    return name;
  }

  /**
   * Délivre une URL de dépôt à usage unique. Le fichier est envoyé directement du
   * navigateur au stockage : il ne transite jamais par ce serveur.
   * En développement avec UPLOADS_DRIVER=local, tous les usages utilisent le dossier local sécurisé.
   */
  async presign(user: AuthenticatedUser, dto: PresignUploadDto) {
    const rule = RULES[dto.purpose];

    if (rule.roles && !user.roles.some((r) => rule.roles!.includes(r.role as RoleName))) {
      throw new ForbiddenException("Vous n'avez pas le droit d'envoyer ce type de fichier");
    }

    if (dto.sizeBytes > rule.maxBytes) {
      const limitMb = Math.round(rule.maxBytes / (1024 * 1024));
      throw new BadRequestException(`Le fichier dépasse la limite autorisée (${limitMb} Mo).`);
    }

    const extension = rule.types[dto.contentType];
    if (!extension) {
      throw new BadRequestException(
        `Type de fichier non accepté. Autorisés : ${Object.keys(rule.types).join(', ')}`,
      );
    }

    // Le nom est entièrement choisi par le serveur : on ignore tout nom fourni par le client
    const key = `${rule.folder}/${user.id}/${randomUUID()}.${extension}`;
    if (this.localStorageEnabled) {
      return { mode: 'local' as const, key };
    }

    const bucket = this.bucketFor(rule.bucket);

    const uploadUrl = await getSignedUrl(
      this.getClient(),
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: dto.contentType,
        ContentLength: dto.sizeBytes,
      }),
      {
        expiresIn: URL_TTL_SECONDS,
        // Signés explicitement : le stockage refuse un envoi dont le type ou la taille diffèrent
        signableHeaders: new Set(['content-type', 'content-length']),
      },
    );

    return {
      mode: 's3' as const,
      uploadUrl,
      key,
      // En-têtes que le navigateur doit envoyer À L'IDENTIQUE avec la requête PUT
      requiredHeaders: { 'Content-Type': dto.contentType },
      expiresInSeconds: URL_TTL_SECONDS,
    };
  }

  async storeLocal(
    user: AuthenticatedUser,
    purpose: UploadPurpose,
    key: string,
    file: LocalUploadedFile,
  ): Promise<string> {
    if (!this.localStorageEnabled) {
      // throw new ServiceUnavailableException('Le stockage local est réservé au développement (UPLOADS_DRIVER=local)');
      throw new ServiceUnavailableException('Le stockage local est désactivé (UPLOADS_DRIVER doit être défini sur local)');
    }
    const rule = RULES[purpose];
    if (rule.roles && !user.roles.some((r) => rule.roles!.includes(r.role as RoleName))) {
      throw new ForbiddenException("Vous n'avez pas le droit d'envoyer ce type de fichier");
    }
    if (file.size < 1 || file.size > rule.maxBytes || file.size !== file.buffer.length) {
      const limitMb = Math.round(rule.maxBytes / (1024 * 1024));
      throw new BadRequestException(`La taille du fichier est invalide (maximum ${limitMb} Mo)`);
    }

    const extension = rule.types[file.mimetype];
    if (!extension || !hasValidFileMagicBytes(file.buffer, file.mimetype)) {
      throw new BadRequestException('Contenu de fichier invalide ou type non accepté');
    }

    this.assertOwnedKey(user, purpose, key);
    if (!new RegExp(`^${rule.folder}/${user.id}/[0-9a-f-]{36}\\.${extension}$`).test(key)) {
      throw new BadRequestException('Clé de fichier invalide');
    }

    const fileName = key.split('/')[2];
    const directory =
      purpose === 'KYC_DOCUMENT'
        ? resolve(this.localStoragePath(), user.id)
        : resolve(this.localStoragePath(), rule.folder, user.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(resolve(directory, fileName), file.buffer, {
      flag: 'wx',
      mode: 0o600,
    });
    return key;
  }

  /**
   * Un utilisateur ne peut rattacher à son dossier (KYC, produit, chat, litige, preuve)
   * qu'un fichier qu'il a lui-même envoyé : la clé commence par son propre identifiant.
   */
  assertOwnedKey(user: AuthenticatedUser, purpose: UploadPurpose, key: string) {
    const prefix = `${RULES[purpose].folder}/${user.id}/`;
    if (!key.startsWith(prefix) || key.includes('..')) {
      throw new ForbiddenException("Ce fichier n'a pas été envoyé par votre compte");
    }
  }

  /** URL publique d'un média produit (espace public uniquement) */
  publicUrlFor(key: string): string {
    if (this.localStorageEnabled) {
      if (
        key.includes('..') ||
        !/^(products|products-videos)\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp|mp4|webm|mov)$/.test(key)
      ) {
        throw new BadRequestException('Clé média produit invalide');
      }
      return `/api/uploads/local/public/${key}`;
    }
    const base = this.config.get<string>('S3_PUBLIC_BASE_URL');
    if (!base) throw new ServiceUnavailableException("Le stockage de fichiers n'est pas configuré");
    return `${base.replace(/\/+$/, '')}/${key}`;
  }

  /**
   * Lecture d'un document privé (KYC, image chat, preuve litige ou preuve livraison) :
   * URL signée de courte durée, réservée aux appelants autorisés par le service métier.
   */
  async signedReadUrl(key: string): Promise<string> {
    if (!key || key.includes('..')) {
      throw new BadRequestException('Clé de fichier invalide');
    }

    let folder: PrivateUploadFolder | null = null;
    if (key.startsWith(`${RULES.KYC_DOCUMENT.folder}/`)) folder = 'kyc';
    else if (key.startsWith(`${RULES.CHAT_IMAGE.folder}/`)) folder = 'chat';
    else if (key.startsWith(`${RULES.DISPUTE_EVIDENCE.folder}/`)) folder = 'disputes';
    else if (key.startsWith(`${RULES.DELIVERY_PROOF.folder}/`)) folder = 'delivery-proofs';

    if (!folder) {
      throw new BadRequestException('Clé de fichier invalide');
    }

    if (this.localStorageEnabled) {
      const pattern =
        folder === 'kyc'
          ? /^kyc\/([0-9a-f-]{36})\/([0-9a-f-]{36}\.(?:jpg|png|pdf))$/
          : new RegExp(`^${folder}\\/([0-9a-f-]{36})\\/([0-9a-f-]{36}\\.(?:jpg|png|webp))$`);
      const match = pattern.exec(key);
      if (!match) throw new BadRequestException('Clé de fichier invalide');
      const expires = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
      const signature = this.localReadSignature(key, expires);
      if (folder === 'kyc') {
        return `/api/uploads/local/${match[1]}/${match[2]}?expires=${expires}&signature=${signature}`;
      }
      return `/api/uploads/local/${folder}/${match[1]}/${match[2]}?expires=${expires}&signature=${signature}`;
    }

    return getSignedUrl(
      this.getClient(),
      new GetObjectCommand({ Bucket: this.bucketFor('private'), Key: key }),
      { expiresIn: URL_TTL_SECONDS },
    );
  }

  async readLocalPublic(
    folder: PublicUploadFolder,
    userId: string,
    fileName: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    if (!this.localStorageEnabled) {
      throw new NotFoundException('Média introuvable');
    }

    const key = `${folder}/${userId}/${fileName}`;
    const validPattern =
      folder === 'products-videos'
        ? /^products-videos\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(mp4|webm|mov)$/
        : /^products\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp)$/;
    if (!validPattern.test(key)) {
      throw new NotFoundException('Média introuvable');
    }

    const root = this.localStoragePath();
    const filePath = resolve(root, folder, userId, fileName);
    const pathFromRoot = relative(root, filePath);
    if (!pathFromRoot || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
      throw new NotFoundException('Média introuvable');
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new NotFoundException('Média introuvable');
      }
      throw error;
    }

    const extension = fileName.split('.').pop()?.toLowerCase() ?? 'jpg';
    const contentType = MIME_BY_EXT[extension] ?? 'application/octet-stream';
    return { buffer, contentType };
  }

  async readLocal(
    userId: string,
    fileName: string,
    expiresValue: string,
    signature: string,
    folder: PrivateUploadFolder = 'kyc',
  ): Promise<{ buffer: Buffer; contentType: string }> {
    if (!this.localStorageEnabled) {
      throw new NotFoundException('Document introuvable');
    }

    const key = `${folder}/${userId}/${fileName}`;
    const validPattern =
      folder === 'kyc'
        ? /^kyc\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|pdf)$/
        : new RegExp(`^${folder}\\/[0-9a-f-]{36}\\/[0-9a-f-]{36}\\.(jpg|png|webp)$`);
    if (!validPattern.test(key)) {
      throw new NotFoundException('Document introuvable');
    }
    const expires = Number(expiresValue);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expires) || expires <= now || expires > now + URL_TTL_SECONDS) {
      throw new UnauthorizedException('Le lien du document a expiré');
    }

    const expected = Buffer.from(this.localReadSignature(key, expires), 'hex');
    const supplied = Buffer.from(signature ?? '', 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new UnauthorizedException('Lien du document invalide');
    }

    const root = this.localStoragePath();
    const filePath =
      folder === 'kyc' ? resolve(root, userId, fileName) : resolve(root, folder, userId, fileName);
    const pathFromRoot = relative(root, filePath);
    if (!pathFromRoot || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
      throw new NotFoundException('Document introuvable');
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new NotFoundException('Document introuvable');
      }
      throw error;
    }

    const extension = fileName.split('.').pop()?.toLowerCase() ?? 'jpg';
    const contentType = MIME_BY_EXT[extension] ?? 'application/pdf';
    return { buffer, contentType };
  }

  async readDigitalFileBuffer(key: string): Promise<Buffer | null> {
    if (!key || key.includes('..')) return null;
    if (!/^digital-books\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/.test(key)) return null;

    if (this.localStorageEnabled) {
      const [, userId, fileName] = key.split('/');
      const root = this.localStoragePath();
      const filePath = resolve(root, 'digital-books', userId, fileName);
      try {
        return await readFile(filePath);
      } catch {
        return null;
      }
    }

    try {
      const res = await this.getClient().send(
        new GetObjectCommand({ Bucket: this.bucketFor('private'), Key: key }),
      );
      if (!res.Body) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of res.Body as any) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch {
      return null;
    }
  }

  private localReadSignature(key: string, expires: number): string {
    const secret = this.config.get<string>('JWT_ACCESS_SECRET');
    if (!secret) throw new Error('JWT_ACCESS_SECRET must be configured for local document storage');
    return createHmac('sha256', secret).update(`${key}.${expires}`).digest('hex');
  }
}
