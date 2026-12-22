import { useState } from 'preact/hooks';
import { findIssuer, login, logout, session } from './auth.ts';
import { NS, parse } from '../src/rdf.ts';
import { app, useApp } from './app-state.ts';
import { Button, Field, Notice } from './ui.tsx';

/** Who is logged in to the other pod, or the form to do so. */
export function Login() {
  const { loggedInAs, settings } = useApp();
  const [address, setAddress] = useState(settings.lastIssuer ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (loggedInAs) {
    return (
      <p class="who">
        <span>Logged in as <strong title={loggedInAs}>{loggedInAs.replace(/^https?:\/\//, '')}</strong></span>
        <button class="link" onClick={() => void logout().then(() => { app.loggedInAs = undefined; app.notify(); })}>Log out</button>
      </p>
    );
  }
  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const url = new URL(/^https?:\/\//.test(address) ? address : `https://${address}`).href;
      app.update({ lastIssuer: address });
      await login(await findIssuer(url));
    } catch (e) {
      setError(`Could not start the login: ${(e as Error).message}`);
      setBusy(false);
    }
  };
  return (
    <form class="inline-form" onSubmit={submit}>
      <Field label="Your other pod" hint="Your pod provider, pod address or WebID.">
        <input value={address} required placeholder="solidcommunity.net" onInput={(e) => setAddress(e.currentTarget.value)} />
      </Field>
      <Button type="submit" variant="primary" disabled={busy}>{busy ? 'Opening login' : 'Log in'}</Button>
      {error && <Notice kind="error">{error}</Notice>}
    </form>
  );
}

/** The storage of the logged-in user, from their profile. */
export async function ownStorage(webId: string): Promise<string | undefined> {
  const response = await session.fetch(webId.split('#')[0], { headers: { accept: 'text/turtle' } });
  if (response.ok) {
    const storage = parse(await response.text(), webId.split('#')[0]).find((q) => q.subject.value === webId && q.predicate.value === NS.pim + 'storage');
    if (storage) return storage.object.value;
  }
  // No pim:storage in the profile: walk up from the WebID to the container marked as a storage.
  for (let url = new URL('.', webId).href; ; url = new URL('..', url).href) {
    const head = await session.fetch(url, { method: 'HEAD' });
    if (head.headers.get('link')?.includes('http://www.w3.org/ns/pim/space#Storage')) return url;
    if (new URL(url).pathname === '/') return undefined;
  }
}
