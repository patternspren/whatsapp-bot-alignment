const { containsTerm, norm } = require('./alignment_config');
const { resolveReplyProposals } = require('./alignment_review');

const STOP_CATEGORY_WORDS = new Set(['sim', 'nao', 'ok', 'alinhamento', 'cancelar', 'cancela', 'desconsiderar']);
const CANCEL_RE = /^(?:cancelar|cancela|cancelar\s+alinhamento|desconsiderar)[.!\s]*$/i;
const MAX_DONE_DRAFTS = 500;

function stripAtMentions(text) {
  return String(text || '').replace(/(?:^|\s)@\S+/g, ' ').trim();
}

function matchCategory(text, tabs = []) {
  const clean = stripAtMentions(text);
  const answer = norm(clean);
  if (!answer || !tabs.length) return { status: 'none', index: -1 };

  const pureNumber = answer.match(/^(?:(?:aba|opcao|#)\s*)?(\d+)[.)\s-]*$/);
  if (pureNumber) {
    const index = Number(pureNumber[1]) - 1;
    return index >= 0 && index < tabs.length
      ? { status: 'matched', index, tabTitle: tabs[index] }
      : { status: 'out_of_range', index: -1 };
  }

  const numberedLabel = answer.match(/^(?:(?:aba|opcao|#)\s*)?(\d+)\s*[.):-]+\s*(.+)$/);
  if (numberedLabel) {
    const index = Number(numberedLabel[1]) - 1;
    const rest = numberedLabel[2].trim();
    if (index >= 0 && index < tabs.length) {
      const tabNorm = norm(tabs[index]);
      if (tabNorm === rest || containsTerm(tabNorm, rest) || containsTerm(rest, tabNorm)) {
        return { status: 'matched', index, tabTitle: tabs[index] };
      }
    }
  }

  const exact = tabs.findIndex(tab => norm(tab) === answer);
  if (exact !== -1) return { status: 'matched', index: exact, tabTitle: tabs[exact] };

  if (answer.length >= 2 && !/^\d/.test(answer) && !/[:=]/.test(clean) &&
      !STOP_CATEGORY_WORDS.has(answer) && answer.split(/\s+/).length <= 5) {
    const partial = tabs
      .map((tab, index) => ({ tab, index, tabNorm: norm(tab) }))
      .filter(({ tabNorm }) => tabNorm && containsTerm(tabNorm, answer));
    if (partial.length === 1) {
      return { status: 'matched', index: partial[0].index, tabTitle: partial[0].tab };
    }
    if (partial.length > 1) {
      return { status: 'ambiguous', index: -1, matches: partial.map(item => item.tab.trim()) };
    }
  }

  return { status: 'none', index: -1 };
}

function categoryIndex(text, tabs) {
  const matched = matchCategory(text, tabs);
  return matched.status === 'matched' ? matched.index : -1;
}

function extractCategoryDirective(text) {
  const lines = String(text || '').split(/\r?\n/);
  const idx = lines.findIndex(line => /^\s*(?:@\S+\s+)*(?:categoria|aba)\s*:\s*(.+)$/i.test(line));
  if (idx === -1) return null;
  const rawValue = lines[idx].replace(/^\s*(?:@\S+\s+)*(?:categoria|aba)\s*:\s*/i, '').trim();
  const remainingText = lines.filter((_, i) => i !== idx).join('\n').trim();
  return { rawValue, remainingText };
}

function createAlignmentFlow({ store, listTabs, readAttachment, validate, write, send, now = Date.now, onError, onComplete }) {
  const drafts = store.load() || {};
  const running = new Map();

  function pruneDone() {
    const doneIds = Object.keys(drafts)
      .filter(id => drafts[id]?.phase === 'done')
      .sort((a, b) => (drafts[a]?.doneAt || 0) - (drafts[b]?.doneAt || 0));
    while (doneIds.length > MAX_DONE_DRAFTS) {
      delete drafts[doneIds.shift()];
    }
  }

  function save(targetOrId, changesOrUpdater) {
    const id = typeof targetOrId === 'string' ? targetOrId : targetOrId.id;
    const current = drafts[id] || (typeof targetOrId === 'object' ? targetOrId : { id });
    const changes = typeof changesOrUpdater === 'function' ? changesOrUpdater(current) : changesOrUpdater;
    const next = { ...current, ...changes };
    drafts[next.id] = next;
    pruneDone();
    store.save({ ...drafts });
    return next;
  }

  function open({ id, group, authorizedSender, messages, ...extra }) {
    if (drafts[id]) return drafts[id];
    return save({
      id, group, authorizedSender, messages,
      phase: 'menu', messageIds: [], proposals: [], pendingChecks: [], inputSeq: 0, retryAt: 0,
      ...extra
    }, {});
  }

  async function advance(id, sock) {
    while (drafts[id]) {
      let draft = drafts[id];
      if (draft.phase === 'menu') {
        const tabs = await listTabs();
        if (!tabs.length) throw new Error('Nenhuma categoria disponível na planilha');
        draft = drafts[id];
        if (!draft || draft.phase !== 'menu') continue;
        const text = 'Qual alinhamento você quer registrar? Responda com o nome ou o número da categoria.\n' +
          tabs.map((tab, i) => `${i + 1}. ${tab.trim()}`).join('\n');
        const promptId = await send(sock, draft.group, text);
        save(id, cur => ({
          phase: 'category',
          tabs,
          messageIds: [...(cur.messageIds || []), promptId],
          promptAt: now(),
          failures: 0
        }));
        return;
      }

      if (draft.phase === 'validate') {
        const tabs = await listTabs();
        draft = drafts[id];
        if (!draft || draft.phase !== 'validate') continue;
        if (!tabs.includes(draft.tabTitle)) {
          save(id, { phase: 'menu', tabTitle: '', failures: 0 });
          continue;
        }

        while (true) {
          const current = drafts[id];
          if (!current || current.phase !== 'validate') break;
          const pendingMsg = current.messages.find(item => item.attachment && item.summary === undefined);
          if (!pendingMsg) break;
          const tabBeforeRead = current.tabTitle;
          const summary = await readAttachment(sock, current, pendingMsg);
          const afterRead = drafts[id];
          if (!afterRead || afterRead.phase !== 'validate' || afterRead.tabTitle !== tabBeforeRead) break;
          save(id, cur => ({
            messages: cur.messages.map(item =>
              item.id === pendingMsg.id && item.summary === undefined ? { ...item, summary } : item)
          }));
        }

        draft = drafts[id];
        if (!draft || draft.phase !== 'validate') continue;
        if (draft.messages.some(item => item.attachment && item.summary === undefined)) continue;

        const seqBefore = draft.inputSeq || 0;
        const tabBefore = draft.tabTitle;
        const result = await validate(sock, draft);
        const afterValidate = drafts[id];
        if (!afterValidate || afterValidate.phase !== 'validate') return;
        if ((afterValidate.inputSeq || 0) !== seqBefore || afterValidate.tabTitle !== tabBefore) {
          continue;
        }
        if (!result.valid) {
          save(id, {
            phase: 'question',
            tabs,
            question: result.question,
            proposals: result.proposals || [],
            pendingChecks: result.pendingChecks || [],
            failures: 0
          });
        } else {
          save(id, {
            phase: 'write',
            records: result.records,
            proposals: [],
            pendingChecks: [],
            receipts: [],
            failures: 0
          });
        }
        continue;
      }

      if (draft.phase === 'question') {
        const seqBefore = draft.inputSeq || 0;
        const promptId = await send(sock, draft.group, draft.question);
        const afterSend = drafts[id];
        if (!afterSend || afterSend.phase !== 'question') return;
        if ((afterSend.inputSeq || 0) !== seqBefore) {
          save(id, cur => ({
            phase: 'validate',
            messageIds: [...(cur.messageIds || []), promptId],
            promptAt: now(),
            failures: 0
          }));
          continue;
        }
        save(id, cur => ({
          phase: 'reply',
          messageIds: [...(cur.messageIds || []), promptId],
          promptAt: now(),
          failures: 0
        }));
        return;
      }

      if (draft.phase === 'write') {
        while (drafts[id] && drafts[id].phase === 'write' && drafts[id].receipts.length < drafts[id].records.length) {
          const current = drafts[id];
          const idx = current.receipts.length;
          const result = await write(current, current.records[idx], idx);
          if (result.question) {
            save(id, { phase: 'question', question: result.question, proposals: result.proposals || [] });
            const promptId = await send(sock, current.group, result.question);
            save(id, cur => ({
              phase: 'reply',
              messageIds: [...(cur.messageIds || []), promptId],
              promptAt: now(),
              failures: 0
            }));
            return;
          }
          save(id, cur => ({ receipts: [...cur.receipts, result.row] }));
        }
        const finished = drafts[id];
        if (!finished || finished.phase !== 'write') return;
        const rows = finished.receipts.join(', ');
        await send(sock, finished.group, `Alinhamento registrado na aba “${finished.tabTitle.trim()}”. ${finished.receipts.length === 1 ? 'Linha' : 'Linhas'}: ${rows}.`);
        const cleanupSnapshot = drafts[id];
        save(id, {
          phase: 'done', doneAt: now(), messages: [], records: [], receipts: [], tabs: [],
          question: '', proposals: [], pendingChecks: [], failures: 0
        });
        onComplete?.(cleanupSnapshot);
        return;
      }

      return;
    }
  }

  const needsWork = draft => ['menu', 'validate', 'question', 'write'].includes(draft.phase);

  function run(sock, group) {
    if (!sock) return Promise.resolve();
    return Promise.all(Object.values(drafts).filter(draft => needsWork(draft) &&
      (!group || draft.group === group) && draft.retryAt <= now()).map(draft => {
      if (running.has(draft.id)) return running.get(draft.id);
      const task = advance(draft.id, sock).catch(async error => {
        const current = drafts[draft.id];
        if (!current || current.phase === 'done') return;
        const failures = (current.failures || 0) + 1;
        const delay = Math.min(30_000 * 2 ** Math.min(failures - 1, 5), 300_000);
        save(current.id, { failures, retryAt: now() + delay });
        onError?.(error, current.phase);
        if (current.phase === 'validate' && failures === 1) {
          await send(sock, current.group, 'A validação está pendente. Guardei esta coleta e vou tentar novamente automaticamente.').catch(() => {});
        }
      }).finally(() => running.delete(draft.id));
      running.set(draft.id, task);
      return task;
    }));
  }

  function routeResult(draftId, message) {
    return message?.attachment ? { draftId } : true;
  }

  function buildReplyMessage(draft, message, overrideText = null) {
    const effectiveText = overrideText === null ? message.text : overrideText;
    const promptId = draft.messageIds?.at(-1) || '';
    const isReplyContext = draft.phase === 'reply' || Boolean(draft.question);
    const confirmedProposals = isReplyContext
      ? resolveReplyProposals(effectiveText, draft.proposals || [], promptId)
      : [];
    return {
      ...message,
      text: effectiveText,
      ...(isReplyContext ? { reply: true, promptId, askedQuestion: draft.question || '' } : {}),
      ...(confirmedProposals.length ? { confirmedProposals } : {})
    };
  }

  function route({
    group, quotedId, text, message, mentioned, authorized, isSupplement, pendingOnly,
    canAnswerUnquoted = () => true,
    isSameRequester = canAnswerUnquoted,
    isNewAlignmentIntent = false
  }) {
    const cleanText = stripAtMentions(text);
    const candidates = Object.values(drafts).filter(draft => draft.group === group && draft.phase !== 'done');
    const quoted = quotedId && candidates.find(draft => (draft.messageIds || []).includes(quotedId));
    if (!quoted && quotedId) return null;

    const eligible = quoted ? [] : candidates.filter(draft => {
      if (pendingOnly && draft.promptAt && Date.parse(message.timestamp) < Math.floor(draft.promptAt / 1000) * 1000) {
        return false;
      }
      if (mentioned && isNewAlignmentIntent) return false;

      if (draft.phase === 'category') {
        const cat = matchCategory(cleanText, draft.tabs);
        const directive = extractCategoryDirective(cleanText);
        if (CANCEL_RE.test(cleanText) && isSameRequester(draft)) return true;
        if ((cat.status !== 'none' || directive) && (canAnswerUnquoted(draft) || isSameRequester(draft))) return true;
        return Boolean(isSupplement && !mentioned && canAnswerUnquoted(draft));
      }
      if (draft.phase === 'reply') {
        if (!mentioned && canAnswerUnquoted(draft)) return true;
        return Boolean(mentioned && isSameRequester(draft));
      }
      if (['menu', 'validate', 'question'].includes(draft.phase)) {
        const allowedSender = mentioned ? isSameRequester(draft) : canAnswerUnquoted(draft);
        return Boolean(allowedSender && (isSupplement || Boolean(draft.question) || extractCategoryDirective(cleanText)));
      }
      return false;
    });

    if (!quoted && eligible.length > 1) {
      return 'Há mais de um alinhamento em aberto. Use “Responder” na mensagem do alinhamento certo.';
    }
    const draft = quoted || eligible[0];
    if (!draft) return null;
    if (!authorized(draft)) return quoted ? 'Você não está autorizado a responder a esta solicitação.' : null;
    if (draft.messages.some(item => item.id === message.id) || draft.choiceId === message.id) return true;

    if (CANCEL_RE.test(cleanText) && !draft.receipts?.length) {
      const cleanupSnapshot = drafts[draft.id];
      save(draft.id, {
        phase: 'done', doneAt: now(), messages: [], records: [], receipts: [], tabs: [],
        question: '', proposals: [], pendingChecks: [], failures: 0
      });
      onComplete?.(cleanupSnapshot);
      return 'Coleta de alinhamento cancelada.';
    }

    if (draft.phase === 'write') {
      return quoted ? 'Estou concluindo a gravação deste alinhamento na planilha. Aguarde a confirmação da linha.' : null;
    }

    const directive = extractCategoryDirective(cleanText);
    if (directive && draft.tabs?.length) {
      if (draft.phase === 'reply' && quoted && quotedId !== draft.messageIds.at(-1)) {
        return 'Responda à pergunta mais recente deste alinhamento.';
      }
      const cat = matchCategory(directive.rawValue, draft.tabs);
      if (cat.status === 'ambiguous') {
        return `“${directive.rawValue}” corresponde a mais de uma categoria (${cat.matches.join(', ')}). Informe o número ou o nome completo.`;
      }
      if (cat.status !== 'matched') {
        return 'Essa categoria não está na lista original. Informe o nome ou número de uma das opções apresentadas.';
      }
      if (draft.receipts?.length) {
        return 'Já há registros nesta categoria. Mencione o bot para iniciar outro alinhamento.';
      }
      save(draft.id, cur => {
        const tabChanged = cat.tabTitle !== cur.tabTitle;
        let nextMessages = tabChanged
          ? cur.messages.map(item => item.attachment ? { ...item, summary: undefined } : item)
          : cur.messages.slice();
        if (directive.remainingText || message.attachment) {
          nextMessages = [...nextMessages, buildReplyMessage(cur, message, directive.remainingText)];
        }
        return {
          phase: 'validate',
          messages: nextMessages,
          tabTitle: cat.tabTitle,
          choiceId: message.id,
          proposals: [],
          pendingChecks: tabChanged ? [] : cur.pendingChecks,
          inputSeq: (cur.inputSeq || 0) + 1,
          retryAt: 0,
          failures: 0
        };
      });
      return routeResult(draft.id, message);
    }

    if (draft.phase === 'category') {
      const cat = matchCategory(cleanText, draft.tabs);
      if (cat.status === 'matched') {
        save(draft.id, cur => ({
          phase: 'validate',
          messages: message.attachment ? [...cur.messages, { ...message, text: '' }] : cur.messages,
          tabTitle: cat.tabTitle,
          choiceId: message.id,
          inputSeq: (cur.inputSeq || 0) + 1,
          retryAt: 0,
          failures: 0
        }));
        return routeResult(draft.id, message);
      }
      if (cat.status === 'none' && isSupplement) {
        save(draft.id, cur => ({
          messages: [...cur.messages, message],
          inputSeq: (cur.inputSeq || 0) + 1
        }));
        return { draftId: draft.id };
      }
      if (cat.status === 'ambiguous') {
        return `“${cleanText}” corresponde a mais de uma categoria (${cat.matches.join(', ')}). Responda com o número ou o nome completo.`;
      }
      return `Responda com o nome da categoria ou com um número de 1 a ${draft.tabs.length}.`;
    }

    if (draft.phase === 'reply' && quoted && quotedId !== draft.messageIds.at(-1)) {
      return 'Responda à pergunta mais recente deste alinhamento.';
    }

    if (draft.phase === 'menu') {
      save(draft.id, cur => ({
        messages: [...cur.messages, message],
        inputSeq: (cur.inputSeq || 0) + 1
      }));
      return routeResult(draft.id, message);
    }

    save(draft.id, cur => ({
      phase: 'validate',
      messages: [...cur.messages, buildReplyMessage(cur, message)],
      proposals: [],
      inputSeq: (cur.inputSeq || 0) + 1,
      retryAt: 0,
      failures: 0
    }));
    return routeResult(draft.id, message);
  }

  return {
    open,
    route,
    run,
    get: id => drafts[id] || null,
    openInGroup: group => Object.values(drafts).filter(d => d.group === group && d.phase !== 'done'),
    pending: () => [...running.values()]
  };
}

module.exports = { createAlignmentFlow, matchCategory, categoryIndex };
