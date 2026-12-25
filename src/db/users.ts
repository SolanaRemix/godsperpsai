import { eq } from 'drizzle-orm';
import { db } from './index.ts';
import { users } from './schema.ts';

export async function upsertFirebaseUserDrizzle(params: {
  id: string;
  firebaseUid: string;
  username: string;
  email: string | null;
  emailVerified: boolean;
  role: string;
}) {
  try {
    const result = await db
      .insert(users)
      .values({
        id: params.id,
        username: params.username,
        firebaseUid: params.firebaseUid,
        email: params.email,
        emailVerified: params.emailVerified,
        role: params.role,
        passwordHash: 'FIREBASE_AUTH_EXTERNAL',
        passwordSalt: 'FIREBASE_AUTH_EXTERNAL',
        active: true,
        suspended: false,
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: users.firebaseUid,
        set: {
          email: params.email,
          emailVerified: params.emailVerified,
          lastLoginAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0] ?? null;
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function getUserByFirebaseUid(firebaseUid: string) {
  try {
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.firebaseUid, firebaseUid))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    console.error('Database user lookup failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}
