import { describe, expect, it, spyOn } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { LoginTicket, OAuth2Client } from 'google-auth-library';
import { AuthService } from '../src/modules/auth/auth.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/common/audit/audit.service';
import { AfricasTalkingSmsService } from '../src/modules/realtime/africastalking-sms.service';

function createAuthService(prisma: Record<string, any>) {
  return new AuthService(
    prisma as unknown as PrismaService,
    { signAsync: async () => 'test-token' } as unknown as JwtService,
    new ConfigService({ GOOGLE_CLIENT_ID: 'google-client-id' }),
    { log: async () => undefined } as unknown as AuditService,
    {} as AfricasTalkingSmsService,
  );
}

describe('Google authentication', () => {
  it('creates only a verified customer account and returns the usual session tokens', async () => {
    let createdUser: Record<string, any> | undefined;
    const prisma = {
      user: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async ({ data }: { data: Record<string, any> }) => {
          createdUser = data;
          return {
            id: 'user-id',
            status: 'ACTIVE',
            roles: [{ role: 'CUSTOMER' }],
          };
        },
      },
    };
    const verify = spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google-subject',
        email: 'Customer@Example.com',
        email_verified: true,
        name: 'Customer Example',
      }),
    } as LoginTicket);

    try {
      const result = await createAuthService(prisma).loginWithGoogle('signed-google-token');

      expect(result).toEqual({ accessToken: 'test-token', refreshToken: 'test-token' });
      expect(createdUser).toMatchObject({
        email: 'customer@example.com',
        googleSubject: 'google-subject',
        passwordHash: null,
        fullName: 'Customer Example',
        status: 'ACTIVE',
        roles: { create: [{ role: 'CUSTOMER' }] },
      });
    } finally {
      verify.mockRestore();
    }
  });

  it('rejects Google identities without a verified email', async () => {
    const prisma = {
      user: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async () => {
          throw new Error('Unverified Google identity must not create a user');
        },
      },
    };
    const verify = spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google-subject',
        email: 'customer@example.com',
        email_verified: false,
      }),
    } as LoginTicket);

    try {
      await expect(
        createAuthService(prisma).loginWithGoogle('signed-google-token'),
      ).rejects.toThrow('email vérifiée');
    } finally {
      verify.mockRestore();
    }
  });

  it('links a verified Google identity to an existing account with the same email', async () => {
    let updatedUser: Record<string, any> | undefined;
    const existingUser = {
      id: 'existing-user-id',
      email: 'customer@example.com',
      googleSubject: null,
      status: 'ACTIVE',
      roles: [{ role: 'CUSTOMER' }],
    };
    const prisma = {
      user: {
        findUnique: async () => null,
        findFirst: async () => existingUser,
        update: async ({ data }: { data: Record<string, any> }) => {
          updatedUser = data;
          return { ...existingUser, ...data };
        },
      },
    };
    const verify = spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'linked-google-subject',
        email: 'Customer@Example.com',
        email_verified: true,
      }),
    } as LoginTicket);

    try {
      const result = await createAuthService(prisma).loginWithGoogle('signed-google-token');
      expect(result).toEqual({ accessToken: 'test-token', refreshToken: 'test-token' });
      expect(updatedUser).toMatchObject({ googleSubject: 'linked-google-subject' });
    } finally {
      verify.mockRestore();
    }
  });
});
