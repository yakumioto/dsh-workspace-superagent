// What starts a plugin-owned temporary Session. The Session lifecycle is
// shared; a trigger only selects its source kind and whether the Session joins
// Workspace membership (the prompt builder is chosen by the same trigger). A
// worker or review Session is also bound to its Run through the Session
// registry.
export const TRIGGERS = {
  im: {
    sourceKind: 'superagent-im',
    attachToWorkspace: false,
  },
  worker: {
    sourceKind: 'superagent-worker',
    attachToWorkspace: true,
  },
  review: {
    sourceKind: 'superagent-worker',
    attachToWorkspace: true,
  },
}

export const PROMPT_KEYS = ['worker', 'review', 'im']
