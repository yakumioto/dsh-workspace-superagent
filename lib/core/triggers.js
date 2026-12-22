// What starts a plugin-owned temporary Session. The Session lifecycle is
// shared; a trigger only selects its source kind (the prompt builder is
// chosen by the same trigger). A worker or review Session is also bound to
// its Run through the Session registry.
export const TRIGGERS = {
  im: {
    sourceKind: 'superagent-im',
  },
  worker: {
    sourceKind: 'superagent-worker',
  },
  review: {
    sourceKind: 'superagent-worker',
  },
}

export const PROMPT_KEYS = ['worker', 'review', 'im']
