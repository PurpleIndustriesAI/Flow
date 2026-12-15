export const FLOW_SLOT = 'flow_assistant';
export const FLOW_PROJECT = 'D:\\projects\\Flow';

const samePath = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === FLOW_PROJECT.replace(/\\/g, '/').toLowerCase();

export async function openFlowChat(api) {
  const slots = await api.get('/api/chat/slots');
  if (!Array.isArray(slots)) throw new Error('Crew did not return its conversation list.');
  let slot = slots.find(item => item.key === FLOW_SLOT);
  if (!slot) {
    slot = await api.post('/api/chat/slots', { name: FLOW_SLOT, agent: 'codexcrew', title: 'Flow assistant' });
    if (slot?.key !== FLOW_SLOT) throw new Error('Crew did not confirm the Flow conversation.');
  }
  if (!samePath(slot.project)) {
    if (slot.running || slot.stopping || Number(slot.messages) > 0) throw new Error('Review the existing Flow conversation project in Crew before changing it.');
    const result = await api.post('/api/chat/slots/' + FLOW_SLOT + '/project', { project: FLOW_PROJECT });
    if (result?.ok !== true || !samePath(result.project)) throw new Error('Crew did not confirm the Flow project.');
  }
  return FLOW_SLOT;
}
