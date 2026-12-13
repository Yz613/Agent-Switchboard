import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { cert, getApp, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AuthenticatedUser {
  uid: string;
  email: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export interface VerifiedTokenPayload {
  uid: string;
  email?: string;
  email_verified?: boolean;
}

export type TokenVerifier = (token: string) => Promise<VerifiedTokenPayload>;

export interface FirebaseAuthConfigOptions {
  projectId?: string;
  serviceAccountJson?: string;
  appletConfigPath?: string;
  appName?: string;
  checkRevoked?: boolean;
}

interface ResolvedFirebaseConfig {
  projectId: string;
  serviceAccount?: ServiceAccount;
}

export function resolveFirebaseConfig(
  options: FirebaseAuthConfigOptions = {},
): ResolvedFirebaseConfig {
  const rawServiceAccount = (
    options.serviceAccountJson ?? process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? ''
  ).trim();

  if (rawServiceAccount) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawServiceAccount) as Record<string, unknown>;
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
    }

    const saProjectId =
      typeof parsed.project_id === 'string'
        ? parsed.project_id.trim()
        : typeof parsed.projectId === 'string'
          ? parsed.projectId.trim()
          : '';

    if (!saProjectId) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing a valid project_id.');
    }

    return {
      projectId: saProjectId,
      serviceAccount: parsed as ServiceAccount,
    };
  }

  const envProjectId = (
    options.projectId ??
    process.env.FIREBASE_PROJECT_ID ??
    process.env.GOOGLE_CLOUD_PROJECT ??
    process.env.GCLOUD_PROJECT ??
    ''
  ).trim();

  if (envProjectId) {
    return { projectId: envProjectId };
  }

  const configPath =
    options.appletConfigPath ?? path.resolve(__dirname, '..', 'firebase-applet-config.json');

  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as { projectId?: unknown };
      const fileProjectId = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
      if (fileProjectId) {
        return { projectId: fileProjectId };
      }
    } catch {
      throw new Error(`Failed to parse Firebase project configuration at ${configPath}.`);
    }
  }

  throw new Error(
    'Firebase Admin configuration is missing. Set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_PROJECT_ID, or provide firebase-applet-config.json with a valid projectId.',
  );
}

export function createFirebaseTokenVerifier(
  options: FirebaseAuthConfigOptions = {},
): TokenVerifier {
  const config = resolveFirebaseConfig(options);
  const appName = options.appName ?? 'switchboard-admin';
  const checkRevoked = options.checkRevoked ?? true;

  const existing = getApps().find((app) => app.name === appName);
  const adminApp = existing
    ? getApp(appName)
    : initializeApp(
        config.serviceAccount
          ? {
              credential: cert(config.serviceAccount),
              projectId: config.projectId,
            }
          : {
              projectId: config.projectId,
            },
        appName,
      );

  const adminAuth = getAuth(adminApp);

  return async (token: string): Promise<VerifiedTokenPayload> => {
    const decoded = await adminAuth.verifyIdToken(token, checkRevoked);
    return {
      uid: decoded.uid,
      email: decoded.email,
      email_verified: decoded.email_verified,
    };
  };
}

export function extractBearerToken(authorizationHeader: unknown): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const match = authorizationHeader.trim().match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return null;
  }
  return match[1] || null;
}

export function createFirebaseAuthMiddleware(verifyToken: TokenVerifier): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const decoded = await verifyToken(token);
      if (
        !decoded ||
        typeof decoded.uid !== 'string' ||
        !decoded.uid.trim() ||
        typeof decoded.email !== 'string' ||
        !decoded.email.trim() ||
        decoded.email_verified !== true
      ) {
        res.status(401).json({ error: 'Invalid or expired authentication token.' });
        return;
      }

      req.user = {
        uid: decoded.uid,
        email: decoded.email,
      };
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
  };
}
