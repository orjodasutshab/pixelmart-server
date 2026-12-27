import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { bearer } from 'better-auth/plugins';
import { db } from '../models/db.js';

function createAuth() {
  const mongo = (db as any).mongoDb; // available after db.init()
  return betterAuth({
    secret: process.env.BETTER_AUTH_SECRET || process.env.JWT_SECRET,
    baseURL: process.env.BETTER_AUTH_URL || process.env.BACKEND_URL || 'http://localhost:4000',
    database: mongo ? mongodbAdapter(mongo) : memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true, minPasswordLength: 6 },
    session: { expiresIn: 60 * 60 * 24 * 7 },
    plugins: [bearer()],
  });
}

let instance: ReturnType<typeof createAuth> | null = null;
export const getAuth = () => (instance ??= createAuth());

/** Opens a Better Auth session. Pass the password only after it has been verified. */
export async function createBetterSession(email: string, name: string, password?: string): Promise<string> {
  const auth = getAuth();
  const ctx = await auth.$context;
  const found = await ctx.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  const user = found?.user ?? (await ctx.internalAdapter.createUser({ email, name, emailVerified: false }, { method: 'email' } as any));
  if (!password) return (await ctx.internalAdapter.createSession(user.id, false)).token;

  const account = found?.accounts.find((a) => a.providerId === 'credential');
  if (!account) {
    const hash = await ctx.password.hash(password);
    await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: hash });
  } else if (!(await ctx.password.verify({ hash: account.password!, password }))) {
    // Password was changed: store the new hash and end older sessions.
    await ctx.internalAdapter.updatePassword(user.id, await ctx.password.hash(password));
    await ctx.internalAdapter.deleteUserSessions(user.id);
  }
  return (await auth.api.signInEmail({ body: { email, password } })).token;
}

export async function getSessionEmail(token: string): Promise<string | null> {
  const session = await getAuth().api.getSession({ headers: new Headers({ authorization: `Bearer ${token}` }) });
  return session?.user.email ?? null;
}

export async function endSession(token: string): Promise<void> {
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.deleteSession(token);
}

export async function endAllSessions(email: string): Promise<void> {
  const ctx = await getAuth().$context;
  const found = await ctx.internalAdapter.findUserByEmail(email);
  if (found) await ctx.internalAdapter.deleteUserSessions(found.user.id);
}
