import { createElement as h, useEffect, useState } from 'react';
import { useAppApi, useNavigate } from '@codexcrew/app-sdk';
import { openFlowChat } from './crewChatHelpers.mjs';

const pick = { background: 'transparent', color: 'inherit', border: '1px solid var(--border, #2d2f3d)', borderRadius: 9999, fontSize: 12, padding: '4px 8px', maxWidth: 360 };

// Provider and model for the Flow chat. The lists come from Command Core's own registry
// (Flow's /providers route); the choice is applied with Core's chat routes, so AI Usage
// admission and logging cover Flow like any other chat.
export default function FlowChat() {
  const api = useAppApi();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [choices, setChoices] = useState(null);
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('auto');

  useEffect(() => {
    fetch('/api/apps/flow/providers').then((r) => r.json()).then((data) => {
      setChoices(data);
      setProvider(data?.default?.provider || data?.providers?.[0]?.id || '');
      const wanted = data?.default?.model || 'auto';
      const first = (data?.providers || []).find((p) => p.id === data?.default?.provider);
      setModel(first && first.models.some((m) => m.id === wanted && m.available !== false) ? wanted : 'auto');
    }).catch(() => setChoices({ providers: [] }));
  }, []);

  const models = ((choices?.providers || []).find((p) => p.id === provider) || {}).models || [];

  const apply = async () => {
    const slot = await openFlowChat(api);
    if (provider) await api.post('/api/chat/slots/' + slot + '/provider', { provider });
    if (model && model !== 'auto') await api.post('/api/chat/slots/' + slot + '/model', { model });
    return slot;
  };

  const run = async (open) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const slot = await apply();
      if (open) navigate('/chat?sid=' + encodeURIComponent(slot));
      else setNote('Flow chat now uses ' + provider + (model && model !== 'auto' ? ' with ' + model : '') + '.');
    } catch (failure) {
      setError(failure.message || String(failure));
    } finally {
      setBusy(false);
    }
  };

  return h('section', { style: { marginBottom: 16 } },
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
      h('label', { style: { fontSize: 12 } }, 'Provider ',
        h('select', { 'aria-label': 'Flow chat provider', value: provider, style: pick, disabled: busy,
          onChange: (e) => { setProvider(e.target.value); setModel('auto'); } },
          (choices?.providers || []).map((p) => h('option', { key: p.id, value: p.id }, p.label)))),
      h('label', { style: { fontSize: 12 } }, 'Model ',
        h('select', { 'aria-label': 'Flow chat model', value: model, style: pick, disabled: busy,
          onChange: (e) => setModel(e.target.value) },
          models.map((m) => h('option', { key: m.id, value: m.id, disabled: m.available === false }, m.label)))),
      h('button', { type: 'button', disabled: busy || !provider, onClick: () => run(false) }, busy ? 'Applying' : 'Use for Flow chat'),
      h('button', { type: 'button', disabled: busy, onClick: () => run(true) }, busy ? 'Opening Flow chat' : 'Open Flow chat')),
    h('p', { style: { fontSize: 13, margin: '8px 0' } },
      'OpenCode CLI with GLM 5.3 orchestration is the default: GLM 5.3 orchestrates and GLM 5.3 Flash runs subagents and workers. Every provider and model available in Command Core is listed.'),
    note ? h('p', { role: 'status', style: { fontSize: 12 } }, note) : null,
    error ? h('p', { role: 'alert' }, error) : null);
}
