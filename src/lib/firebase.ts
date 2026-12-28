import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  AppCheck,
  getToken as getAppCheckSdkToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
} from 'firebase/app-check';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

const appCheckSiteKey = (
  import.meta.env.VITE_FIREBASE_APP_CHECK_SITE_KEY ||
  firebaseConfig.recaptchaSiteKey ||
  ''
).trim();

let appCheckInstance: AppCheck | null = null;
if (typeof window !== 'undefined' && appCheckSiteKey) {
  try {
    appCheckInstance = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey),
      isTokenAutoRefreshEnabled: true,
    });
  } catch {
    appCheckInstance = null;
  }
}

export function isFirebaseAppCheckClientConfigured(): boolean {
  return Boolean(appCheckInstance);
}

export async function getFirebaseAppCheckToken(): Promise<string | null> {
  if (!appCheckInstance) return null;
  try {
    const res = await getAppCheckSdkToken(appCheckInstance, false);
    return res?.token?.trim() || null;
  } catch {
    return null;
  }
}

export const signInWithGoogle = () => signInWithPopup(firebaseAuth, googleAuthProvider);
export const logOutFirebase = () => signOut(firebaseAuth);

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await firebaseAuth.authStateReady();
  const user = firebaseAuth.currentUser;
  if (!user) {
    throw new Error('User must be signed in.');
  }
  const [token, appCheckToken] = await Promise.all([
    user.getIdToken(),
    getFirebaseAppCheckToken(),
  ]);
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (appCheckToken) {
    headers.set('X-Firebase-AppCheck', appCheckToken);
  }
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}

