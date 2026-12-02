/** OMP loads this trusted extension explicitly in managed ask-mode runs. */
export default function studioApproval(api) {
  api.registerCommand('studio-approval-gate', { description: 'Studio approval status', handler: async () => {} })
  api.on('tool_call', async (event, context) => {
    if (['read', 'grep', 'find', 'ls'].includes(event.toolName)) return
    try {
      if (await context.ui.confirm('Studio · ' + event.toolName, JSON.stringify(event.input ?? {}))) return
    } catch {}
    return { block: true, reason: 'Tool execution was not approved' }
  })
}
