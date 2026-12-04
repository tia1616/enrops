// The newest app takes over before sign-in (2026-12-04): lib/freshApp.js.
import { activateWaitingApp, takeoverSettled } from './freshApp.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.error(`FAIL  ${name} (got ${JSON.stringify(actual)})`); }
}

/** A fake navigator.serviceWorker. `waiting`: a newer worker is installed; `takesOver`: it answers SKIP_WAITING. */
function fakeSW(opts = {}) {
  const { reg = true, takesOver = true, updateThrows = false, installing = null } = opts;
  const listeners = {};
  const posted = [];
  const sw = {
    posted,
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    getRegistration: async () => (!reg ? undefined : {
      installing,
      update: async () => { if (updateThrows) throw new Error('offline'); },
      get waiting() {
        return !opts.waiting ? null : {
          postMessage: (m) => {
            posted.push(m);
            if (takesOver && m?.type === 'SKIP_WAITING') setTimeout(() => (listeners.controllerchange || []).forEach((f) => f()), 5);
          },
        };
      },
    }),
  };
  return sw;
}

eq('no service worker support', await activateWaitingApp({ sw: undefined }), 'none');
eq('no registration (first visit)', await activateWaitingApp({ sw: fakeSW({ reg: false }) }), 'none');
eq('already current', await activateWaitingApp({ sw: fakeSW() }), 'current');
{
  const sw = fakeSW({ waiting: true });
  eq('an old app with a newer one waiting: it takes over', await activateWaitingApp({ sw }), 'activated');
  eq('it was told SKIP_WAITING', sw.posted, [{ type: 'SKIP_WAITING' }]);
}
eq('an update check that fails still goes on', await activateWaitingApp({ sw: fakeSW({ updateThrows: true }) }), 'current');
eq('a worker that never takes over: never kept waiting', await activateWaitingApp({ sw: fakeSW({ waiting: true, takesOver: false }), timeoutMs: 50 }), 'timeout');
{
  // A newer worker still installing: it is only "waiting" once installed, so
  // a helper that did not wait for the install would see nothing and say 'current'.
  const opts = { waiting: false };
  const worker = { state: 'installing', fns: [], addEventListener(e, f) { this.fns.push(f); }, removeEventListener() {} };
  const sw = fakeSW(opts);
  const realGet = sw.getRegistration;
  sw.getRegistration = async () => { const r = await realGet(); r.installing = worker; return r; };
  setTimeout(() => { worker.state = 'installed'; opts.waiting = true; worker.fns.forEach((f) => f()); }, 20);
  eq('waits for an install in progress', await activateWaitingApp({ sw }), 'activated');
}
{
  // Takeover slower than the wait: signing in holds until it lands.
  const listeners = [];
  const sw = {
    addEventListener: (ev, fn) => { if (ev === 'controllerchange') listeners.push(fn); },
    getRegistration: async () => ({ installing: null, update: async () => {}, waiting: { postMessage() {} } }),
  };
  eq('a slow takeover times out', await activateWaitingApp({ sw, timeoutMs: 20 }), 'timeout');
  setTimeout(() => listeners.forEach((f) => f()), 30);
  eq('sign-in waits for it to land', await takeoverSettled(500), true);
  eq('nothing pending afterwards', await takeoverSettled(10), true);
}
{
  const sw = { addEventListener() {}, getRegistration: async () => ({ installing: null, update: async () => {}, waiting: { postMessage() {} } }) };
  await activateWaitingApp({ sw, timeoutMs: 10 });
  eq('a takeover that never lands: sign-in goes on after the wait', await takeoverSettled(20), false);
}
eq('getRegistration throwing is treated as current', await activateWaitingApp({ sw: { getRegistration: async () => { throw new Error('denied'); }, addEventListener() {} } }), 'current');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
