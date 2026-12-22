import '@fontsource-variable/atkinson-hyperlegible-next';
import './styles.css';
import { ArrowRightLeft, FolderOpen, HardDrive, RefreshCw } from 'lucide-preact';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { ensurePermission } from '../src/storage/handle.ts';
import { session } from './auth.ts';
import { app, useApp } from './app-state.ts';
import { Files } from './files.tsx';
import { Move } from './move.tsx';
import { Storage } from './storage.tsx';
import { Sync } from './sync.tsx';
import { Button, Notice } from './ui.tsx';

const VIEWS = {
  files: { label: 'Files', icon: FolderOpen, view: Files },
  move: { label: 'Move', icon: ArrowRightLeft, view: Move },
  sync: { label: 'Sync', icon: RefreshCw, view: Sync },
  storage: { label: 'Storage', icon: HardDrive, view: Storage },
};
type ViewName = keyof typeof VIEWS;

function App() {
  const { phase, pod } = useApp();
  // Kept across the login redirect.
  const [name, setName] = useState<ViewName>(() => (sessionStorage.getItem('view') as ViewName) ?? 'files');
  const go = (next: ViewName) => {
    sessionStorage.setItem('view', next);
    setName(next);
  };
  if (phase.name !== 'ready') {
    return (
      <main class="splash">
        {phase.name === 'starting' && <p role="status">{phase.text}</p>}
        {phase.name === 'failed' && (
          <>
            <Notice kind="error">{phase.error}</Notice>
            <div class="actions">
              <Button variant="primary" onClick={() => location.reload()}>Try again</Button>
              {phase.temporary && <Button onClick={() => void app.open({ kind: 'memory' }).catch((e) => app.fail(e))}>Use a temporary pod</Button>}
            </div>
          </>
        )}
        {phase.name === 'reconnect' && (
          <>
            <h1>Your pod is in the folder “{phase.folder.name}”</h1>
            <p>The browser asks again before it opens a folder.</p>
            <div class="actions">
              <Button
                variant="primary"
                onClick={async () => {
                  if (await ensurePermission(phase.folder)) await app.open({ kind: 'folder', handle: phase.folder }).catch((e) => app.fail(e));
                }}
              >
                Open folder
              </Button>
              <Button onClick={() => void app.open({ kind: 'opfs' }).catch((e) => app.fail(e))}>Use browser storage</Button>
            </div>
          </>
        )}
      </main>
    );
  }
  const View = VIEWS[name].view;
  return (
    <>
      <header class="top">
        <strong>Zeroth Pod</strong>
        <nav aria-label="Views">
          {(Object.keys(VIEWS) as ViewName[]).map((key) => {
            const { label, icon: Icon } = VIEWS[key];
            return (
              <button key={key} aria-current={key === name ? 'page' : undefined} onClick={() => go(key)}>
                <Icon size={16} aria-hidden /> <span>{label}</span>
              </button>
            );
          })}
        </nav>
        <span class="where" title={pod.baseUrl}>{pod.storage}</span>
      </header>
      {/* Files stays mounted, so switching views does not lose an unsaved edit. */}
      <main key={pod.config.id} hidden={name !== 'files'}><Files /></main>
      {name !== 'files' && <main key={pod.config.id + name}><View /></main>}
    </>
  );
}

render(<App />, document.getElementById('app')!);
void app.start();
// For tests and the browser console.
Object.assign(globalThis, { zeroth: app, zerothSession: session });
