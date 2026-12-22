// Logging in to another pod with Solid-OIDC (Inrupt's browser client).

import { Session } from '@inrupt/solid-client-authn-browser';
import { networkFetch } from '../src/pod/client.ts';

export const session = new Session();

/** Finish a login redirect, or restore the previous session silently. */
export async function restoreSession() {
  try {
    await session.handleIncomingRedirect({ restorePreviousSession: true, url: location.href });
  } catch (error) {
    console.warn('login restore failed', error);
  }
  return session.info;
}

/** The OIDC issuer for a pod or WebID: solid:oidcIssuer from the profile, else the pod's origin. */
export async function findIssuer(podOrWebId: string): Promise<string> {
  const fetch = networkFetch();
  const url = new URL(podOrWebId);
  const candidates = [podOrWebId.includes('#') ? podOrWebId : url.origin + url.pathname.split('/').slice(0, 2).join('/') + '/profile/card#me'];
  for (const webId of candidates) {
    try {
      const response = await fetch(webId.split('#')[0], { headers: { accept: 'text/turtle' } });
      if (!response.ok) continue;
      const text = await response.text();
      const match = /oidcIssuer>?\s*<([^>]+)>/.exec(text) ?? /solid:oidcIssuer\s+<([^>]+)>/.exec(text);
      if (match) return new URL(match[1], webId).href;
    } catch {
      // try the next guess
    }
  }
  return url.origin + '/';
}

export async function login(issuer: string) {
  await session.login({
    oidcIssuer: issuer,
    redirectUrl: location.href.split('#')[0].split('?')[0],
    clientName: 'Zeroth Pod',
  });
}

export async function logout() {
  await session.logout({ logoutType: 'app' });
}
