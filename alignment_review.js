const {
  containsTerm, enrichFromConfig, equipmentReferences, findVesselCandidate,
  inspectTaxonomyMatch, listKnownClasses, listKnownVessels, norm
} = require('./alignment_config');
const { verifyExtractions } = require('./gemini_conversation');
const { equipmentIdentity, isKnown } = require('./alignment_history');

const FIELD_KEYS = {
  'Equipment Class': 'class', Maker: 'maker', Model: 'model',
  'Stationary Equipment Class': 'stationary_class', 'Stationary Maker': 'stationary_maker',
  'Stationary Model': 'stationary_model', Document: 'document', Data: 'date',
  Motivacao: 'motivation', Executor: 'executor', Metodo: 'method',
  'Axial vertical': 'axial_vertical', 'Axial horizontal': 'axial_horizontal',
  'Radial vertical': 'radial_vertical', 'Radial horizontal': 'radial_horizontal',
  'Coupling gap': 'coupling_gap', 'Padrão': 'standard', 'Axial tolerance': 'axial_tolerance',
  'Radial tolerance': 'radial_tolerance', 'Coupling gap tolerance': 'gap_tolerance'
};
const KEY_LABELS = Object.fromEntries(Object.entries(FIELD_KEYS).map(([label, key]) => [key, label]));
const fieldsByNorm = new Map(Object.keys(FIELD_KEYS).map(label => [norm(label), label]));

function hasAffirmativeConfirmation(text) {
  const clean = String(text || '').replace(/(?:^|\s)@\S+/g, ' ').trim();
  if (!clean) return false;
  const firstClause = clean.split(/[\r\n,;]+/)[0].trim();
  if (!firstClause || /[:=?]|\bn[aã]o\b/i.test(firstClause)) return false;
  return /^(?:sim|ok|confirmo|confirmad[oa]|corret[oa]|cert[oa]|exato|positivo|isso(?:\s+mesmo)?|[eé]\s+ess[ea](?:\s+mesm[oa])?|pode\s+(?:confirmar|registrar|gravar))(?:\b|[.!])/i.test(firstClause);
}

function resolveReplyProposals(text, proposals = [], promptId = '') {
  if (!Array.isArray(proposals) || !proposals.length) return [];
  const clean = String(text || '').replace(/(?:^|\s)@\S+/g, ' ').trim();
  if (!clean) return [];
  const cleanNorm = norm(clean);
  const affirmative = hasAffirmativeConfirmation(clean);
  const confirmed = [];
  for (const proposal of proposals) {
    if (!proposal?.field || !isKnown(proposal.proposed)) continue;
    const proposedNorm = norm(proposal.proposed);
    const originalNorm = norm(proposal.original || '');
    const explicitDifferent = clean.split(/\r?\n/).some(line => {
      const m = line.match(/^([^:=]+)\s*[:=]\s*(.+)$/);
      if (!m) return false;
      const label = norm(m[1]);
      const matchesField = (proposal.field === 'vessel' && /^(?:vessel|embarcacao|navio)$/.test(label)) ||
        (proposal.field === 'equipment' && /^(?:equipment|equipamento|equipment\s*\/?\s*tag|tag\s+do\s+equipamento)$/.test(label)) ||
        (KEY_LABELS[proposal.field] && norm(KEY_LABELS[proposal.field]) === label);
      return matchesField && norm(m[2]) !== proposedNorm;
    });
    if (explicitDifferent) continue;
    const namesProposed = proposedNorm && containsTerm(cleanNorm, proposedNorm) && !/\bn[aã]o\b/i.test(clean);
    const insistsOriginalOnly = originalNorm && originalNorm !== proposedNorm &&
      containsTerm(cleanNorm, originalNorm) && !containsTerm(cleanNorm, proposedNorm);
    if (insistsOriginalOnly) continue;
    if (affirmative || namesProposed) {
      confirmed.push({
        field: proposal.field,
        label: proposal.label || KEY_LABELS[proposal.field] || proposal.field,
        value: proposal.proposed,
        original: proposal.original || '',
        promptId: promptId || proposal.promptId || '',
        replyQuote: clean.slice(0, 240)
      });
    }
  }
  return confirmed;
}

function imageConflicts(messages, equipment, single, sources) {
  const conflicts = new Map();
  for (const [index, message] of messages.entries()) {
    for (const section of String(message.summary || '').split(/--- OUTRO EQUIPAMENTO ---/i)) {
      const identified = section.match(/^\s*Equipamento:\s*(.+)$/im)?.[1];
      if (identified ? equipmentIdentity(identified) !== equipmentIdentity(equipment) : !single) continue;
      for (const line of section.split('\n')) {
        const measured = line.match(/^([^:]+):\s*.+\(fonte:/i);
        if (measured) conflicts.delete(norm(measured[1]));
        if (!line.startsWith('DIVERGENCIA_MEDICAO: ')) continue;
        try {
          const conflict = JSON.parse(line.slice('DIVERGENCIA_MEDICAO: '.length));
          const field = norm(conflict.field);
          if (fieldsByNorm.has(field)) conflicts.set(field, { ...conflict, index });
        } catch {}
      }
    }
  }
  return [...conflicts].flatMap(([field, { index, ...conflict }]) => {
    const replyIndex = sources[fieldsByNorm.get(field)];
    return replyIndex > index && messages[replyIndex]?.reply ? [] : [conflict];
  });
}

function selectQuestionProposals(rawProposals, question, config, extractions, records) {
  if (!question) return [];
  const questionNorm = norm(question);
  const allVessels = listKnownVessels(config);
  const allClasses = listKnownClasses(config);
  const candidates = [...rawProposals];

  if (extractions.length === 1 && records.length === 1) {
    const rec = records[0];
    if (!candidates.some(item => item.field === 'vessel')) {
      const mentionedVessels = allVessels.filter(v => containsTerm(questionNorm, norm(v)));
      if (mentionedVessels.length === 1 && norm(mentionedVessels[0]) !== norm(rec.vessel)) {
        candidates.push({ field: 'vessel', label: 'Vessel', proposed: mentionedVessels[0], original: rec.vessel });
      }
    }
    if (!candidates.some(item => item.field === 'equipment' || item.field === 'class') && !isKnown(rec.class)) {
      const mentionedClasses = allClasses.filter(c => containsTerm(questionNorm, norm(c)));
      if (mentionedClasses.length === 1) {
        candidates.push({ field: 'equipment', label: 'Equipamento', proposed: mentionedClasses[0], original: rec.equipment });
      }
    }
  }

  const byField = new Map();
  for (const item of candidates) {
    if (!item?.field || !isKnown(item.proposed)) continue;
    const list = byField.get(item.field) || [];
    if (!list.some(existing => norm(existing.proposed) === norm(item.proposed))) list.push(item);
    byField.set(item.field, list);
  }

  const bound = [];
  for (const [field, list] of byField.entries()) {
    const inQuestion = list.filter(item => containsTerm(questionNorm, norm(item.proposed)));
    if (inQuestion.length !== 1) continue;
    const chosen = inQuestion[0];
    const chosenNorm = norm(chosen.proposed);
    if (field === 'vessel') {
      const competing = allVessels.filter(v => {
        const vn = norm(v);
        return vn !== chosenNorm && !chosenNorm.includes(vn) && containsTerm(questionNorm, vn);
      });
      if (competing.length) continue;
    } else if (field === 'equipment' || field === 'class') {
      const competing = allClasses.filter(c => {
        const cn = norm(c);
        return cn !== chosenNorm && !chosenNorm.includes(cn) && containsTerm(questionNorm, cn);
      });
      if (competing.length) continue;
    } else if (chosen.competing && containsTerm(questionNorm, norm(chosen.competing))) {
      continue;
    }
    bound.push(chosen);
  }
  return bound;
}

async function reviewAlignment({ draft, groupName, config, schema, gemini, resolve, requiredFields }) {
  const messages = draft.messages.map(message => ({
    ...message,
    text: [
      groupName ? `[Grupo: ${groupName}]` : '',
      message.reply ? '[Resposta à validação]' : '',
      message.askedQuestion ? `[Pergunta anterior do bot: ${String(message.askedQuestion).replace(/\r?\n/g, ' ').slice(0, 400)}]` : '',
      ...(message.confirmedProposals || []).map(item =>
        `[Confirmação vinculada${item.promptId ? ` (${item.promptId})` : ''}: ${item.label}: ${item.value} — evidência na resposta: "${item.replyQuote}"]`),
      String(message.text || '').replace(/Conteúdo lido do anexo:/gi, 'Anexo mencionado:').replace(/^DIVERGENCIA_MEDICAO:/gm, 'Divergência:'),
      message.summary ? `Conteúdo lido do anexo: ${message.summary}` : ''
    ].filter(Boolean).join('\n')
  }));

  const latestConfirmed = new Map();
  for (const [msgIndex, msg] of draft.messages.entries()) {
    if (!msg.reply) continue;
    for (const item of msg.confirmedProposals || []) {
      if (item?.field && isKnown(item.value) && isKnown(item.replyQuote)) {
        latestConfirmed.set(item.field, { ...item, msgIndex, messageId: msg.id || '' });
      }
    }
  }

  const priorChecks = Array.isArray(draft.pendingChecks) ? draft.pendingChecks : [];
  const repliesSince = (atMessageCount) => draft.messages
    .map((msg, index) => ({ msg, index }))
    .filter(({ msg, index }) => msg.reply && index >= atMessageCount);

  const { result, transcript } = await gemini.extract({ ...draft, messages }, 'validação antes de gravar');
  const extractions = verifyExtractions(result, transcript);
  const issues = [];
  const confirmedByUser = [];
  const rawProposals = [];
  const nextPendingChecks = [];
  const records = [];
  const candidates = [];
  const seen = new Set();
  const mappedFields = new Set(schema.flatMap(column => column.mappedAs || []));
  let includeMasterlist = false;

  for (const extraction of extractions) {
    if (!extraction.ok) {
      issues.push('A extração não identificou com segurança o registro. Peça a identificação da embarcação e do equipamento correspondente.');
      includeMasterlist = true;
      continue;
    }
    let { vessel, vesselSource = -1, suggestedVessel = '', equipment, equipmentSource = -1 } = extraction;
    const fields = { ...extraction.fields };
    const fieldSources = { ...extraction.fieldSources };

    const vesselConf = latestConfirmed.get('vessel');
    if (vesselConf && vesselSource <= vesselConf.msgIndex &&
        (!isKnown(vessel) || norm(vessel) === norm(vesselConf.original) || norm(vessel) === norm(vesselConf.value) || extractions.length === 1)) {
      vessel = vesselConf.value;
      vesselSource = vesselConf.msgIndex;
    }
    const eqConf = latestConfirmed.get('equipment');
    if (eqConf && equipmentSource <= eqConf.msgIndex &&
        (!isKnown(equipment) || norm(equipment) === norm(eqConf.original) || norm(equipment) === norm(eqConf.value) || extractions.length === 1)) {
      equipment = eqConf.value;
      equipmentSource = eqConf.msgIndex;
    }
    for (const [label, key] of Object.entries(FIELD_KEYS)) {
      const conf = latestConfirmed.get(key);
      if (conf && (fieldSources[label] ?? -1) <= conf.msgIndex && (extractions.length === 1 || !isKnown(fields[label]) || norm(fields[label]) === norm(conf.original))) {
        fields[label] = conf.value;
        fieldSources[label] = conf.msgIndex;
      }
    }

    const identity = `${vessel} / ${equipment}`;
    const vesselMatch = findVesselCandidate(vessel, config, suggestedVessel);
    let vesselConfirmedOverride = false;
    if (vesselMatch.status !== 'exact') {
      const priorVesselCheck = priorChecks.find(c => c.type === 'vessel_gap' && (!c.original || norm(c.original) === norm(vessel)));
      const afterVessel = priorVesselCheck ? repliesSince(priorVesselCheck.atMessageCount) : [];
      if (priorVesselCheck && isKnown(vessel) && afterVessel.length) {
        if (vesselMatch.status === 'suggested') {
          vesselConfirmedOverride = afterVessel.some(({ msg }) =>
            /\b(?:n[aã]o|manter|mantenha)\b/i.test(msg.text) ||
            (/\b(?:confirmo|confirmado|correto)\b/i.test(msg.text) && containsTerm(norm(msg.text), norm(vessel)) && !containsTerm(norm(msg.text), norm(vesselMatch.canonical))));
        } else if (vesselMatch.status === 'unknown') {
          vesselConfirmedOverride = vesselSource >= priorVesselCheck.atMessageCount ||
            afterVessel.some(({ msg }) => hasAffirmativeConfirmation(msg.text) ||
              (!/\bn[aã]o\b/i.test(msg.text) && containsTerm(norm(msg.text), norm(vessel))));
        }
      }
      if (vesselConfirmedOverride) {
        confirmedByUser.push(`${identity}: embarcação “${vessel}” confirmada pelo participante fora da Masterlist.`);
      } else {
        includeMasterlist = true;
        if (vesselMatch.canonical) {
          rawProposals.push({ field: 'vessel', label: 'Vessel', proposed: vesselMatch.canonical, original: vessel });
          issues.push(`Embarcação informada: “${vessel}”. Sugira “${vesselMatch.canonical}” da Masterlist e peça confirmação (a pessoa pode responder “sim” para confirmar “${vesselMatch.canonical}” ou informar o nome correto).`);
        } else {
          issues.push(`Embarcação “${vessel}” sem correspondência na Masterlist. Peça o nome cadastrado na Masterlist ou confirmação explícita caso seja embarcação nova.`);
        }
        nextPendingChecks.push({
          type: 'vessel_gap',
          original: vessel,
          suggested: vesselMatch.canonical || '',
          atMessageCount: priorVesselCheck?.atMessageCount ?? draft.messages.length
        });
      }
    }

    if (!isKnown(equipment)) issues.push('Peça o nome ou tag do equipamento alinhado.');
    const reported = Object.fromEntries(Object.entries(FIELD_KEYS).flatMap(([label, key]) =>
      isKnown(fields[label]) ? [[key, fields[label]]] : []));
    const canonicalVessel = vesselMatch.status === 'exact' ? vesselMatch.canonical : vessel;
    const lookupVessel = vesselMatch.canonical || canonicalVessel;
    const reference = enrichFromConfig({ vessel: lookupVessel, equipment }, config);
    const glossary = equipmentReferences({ equipment, class: reference.class }, config);
    const taxMatch = inspectTaxonomyMatch({ vessel: lookupVessel, equipment }, config);

    if (isKnown(equipment) && !isKnown(reference.class)) {
      if (taxMatch.vesselCandidates.length > 1) {
        issues.push(`Equipamento “${equipment}” corresponde a mais de um cadastro na Taxonomia de “${lookupVessel}” (${taxMatch.vesselCandidates.join(', ')}). Peça para especificar qual deles.`);
      } else {
        const priorTaxCheck = priorChecks.find(c => c.type === 'taxonomy_gap' && (!c.vessel || norm(c.vessel) === norm(lookupVessel)));
        const afterTax = priorTaxCheck ? repliesSince(priorTaxCheck.atMessageCount) : [];
        const updatedInReply = priorTaxCheck && (
          equipmentSource >= priorTaxCheck.atMessageCount ||
          (fieldSources['Equipment Class'] ?? -1) >= priorTaxCheck.atMessageCount
        ) && (taxMatch.glossaryMatches.length <= 1 || taxMatch.hasNumber || isKnown(reported.class));
        const affirmedInReply = priorTaxCheck && afterTax.some(({ msg }) =>
          (!/\bn[aã]o\b/i.test(msg.text) && containsTerm(norm(msg.text), norm(equipment))) ||
          (priorTaxCheck.singleProposal && hasAffirmativeConfirmation(msg.text)));

        if (updatedInReply || affirmedInReply) {
          confirmedByUser.push(`${identity}: equipamento “${reported.class || equipment}” confirmado pelo participante (sem linha correspondente na Taxonomia de “${lookupVessel}”).`);
        } else {
          if (taxMatch.glossaryMatches.length > 1) {
            issues.push(`Equipamento “${equipment}” não possui linha na Taxonomia de “${lookupVessel}” e o Glossário traz mais de uma opção (${taxMatch.glossaryMatches.join(', ')}). Peça a identificação exata (com número ou classe).`);
          } else {
            issues.push(`Equipamento “${equipment}” sem linha correspondente na Taxonomia de “${lookupVessel}” ou no Glossário. Peça que confirme se deve registrar “${equipment}” ou informe a identificação cadastrada.`);
          }
          nextPendingChecks.push({
            type: 'taxonomy_gap',
            vessel: lookupVessel,
            original: equipment,
            singleProposal: taxMatch.glossaryMatches.length <= 1,
            atMessageCount: priorTaxCheck?.atMessageCount ?? draft.messages.length
          });
        }
      }
    }

    for (const key of ['class', 'maker', 'model']) {
      const label = KEY_LABELS[key];
      if (isKnown(reported[key]) && isKnown(reference[key]) && norm(reported[key]) !== norm(reference[key])) {
        const priorDiv = priorChecks.find(c => c.type === 'divergence' && c.field === key && (!c.vessel || norm(c.vessel) === norm(lookupVessel)));
        const afterDiv = priorDiv ? repliesSince(priorDiv.atMessageCount) : [];
        const choseReference = afterDiv.find(({ msg }) =>
          !/\bn[aã]o\b/i.test(msg.text) &&
          containsTerm(norm(msg.text), norm(reference[key])) &&
          !containsTerm(norm(msg.text), norm(reported[key])));
        if (choseReference) {
          reported[key] = reference[key];
          fieldSources[label] = choseReference.index;
          continue;
        }
        const confirmedReported = priorDiv && (
          (fieldSources[label] ?? -1) >= priorDiv.atMessageCount ||
          afterDiv.some(({ msg }) => !/\bn[aã]o\b/i.test(msg.text) && containsTerm(norm(msg.text), norm(reported[key])))
        );
        if (confirmedReported) {
          confirmedByUser.push(`${identity}: ${key} “${reported[key]}” confirmado pelo participante em vez do cadastro “${reference[key]}”.`);
        } else {
          issues.push(`${identity}: ${key} informado “${reported[key]}” diverge de “${reference[key]}” no cadastro. Peça para confirmar qual valor deve ser registrado.`);
          nextPendingChecks.push({
            type: 'divergence',
            vessel: lookupVessel,
            field: key,
            reported: reported[key],
            reference: reference[key],
            atMessageCount: priorDiv?.atMessageCount ?? draft.messages.length
          });
        }
      }
    }

    for (const conflict of imageConflicts(draft.messages, equipment, extractions.length === 1, fieldSources)) {
      issues.push(`${identity}: ${conflict.field} na legenda “${conflict.caption}” e na imagem “${conflict.visual || 'sem leitura confirmada'}”. Peça a medição final correta.`);
    }
    const observations = Object.entries(fields).filter(([label]) => /antes do ajuste|unidade das medições/i.test(label))
      .map(([label, value]) => `${label}: ${value}`).join('; ');
    const effectiveReference = vesselMatch.status === 'exact' || vesselConfirmedOverride
      ? enrichFromConfig({ vessel: canonicalVessel, equipment }, config)
      : reference;
    const data = { ...effectiveReference, ...reported, vessel: canonicalVessel, equipment, groupName, observations };
    const missing = requiredFields.filter(field => mappedFields.has(field.key) && !isKnown(data[field.key]));
    if (missing.length) issues.push(`${identity}: faltam ${missing.map(field => field.label).join(', ')}.`);
    const identityKey = `${norm(canonicalVessel)}|${equipmentIdentity(equipment)}`;
    if (seen.has(identityKey)) issues.push(`${identity}: mais de um registro foi extraído para o mesmo equipamento. Peça que esclareça os registros e suas datas.`);
    seen.add(identityKey);
    if ((vesselMatch.status === 'exact' || vesselConfirmedOverride) && isKnown(equipment)) {
      const destination = await resolve(data);
      if (!destination.target) issues.push(`${identity}: a linha na aba “${draft.tabTitle.trim()}” está indefinida${destination.rows?.length ? ` (linhas ${destination.rows.join(', ')})` : ''}. Peça a identidade e a data exata para localizar o registro.`);
      if (destination.groupColumnAvailable === false) throw new Error('Coluna de grupo indisponível na aba selecionada');
    }
    candidates.push({
      vessel,
      ...(vesselMatch.canonical && vesselMatch.status !== 'exact' ? { suggestedVessel: vesselMatch.canonical } : {}),
      equipment,
      reported,
      reference,
      glossary,
      ...( !isKnown(reference.class) && taxMatch.vesselTaxonomy.length ? { vesselTaxonomy: taxMatch.vesselTaxonomy.slice(0, 25) } : {} )
    });
    records.push(data);
  }
  if (issues.length && draft.messages.some(message => message.summary === '')) {
    issues.push('Há um anexo sem dados legíveis. Peça os campos pendentes por texto ou uma imagem mais nítida.');
  }
  const validation = await gemini.validateAlignment({
    category: draft.tabTitle,
    candidates,
    issues,
    ...(confirmedByUser.length ? { confirmedByUser } : {}),
    ...(includeMasterlist ? { masterlistVessels: listKnownVessels(config).slice(0, 120) } : {}),
    replies: draft.messages.filter(message => message.reply).slice(-3).map(message => String(message.text || '').slice(0, 1500))
  });
  if (validation.valid && issues.length) throw new Error('Validação ignorou pendências locais');
  const proposals = validation.valid ? [] : selectQuestionProposals(rawProposals, validation.question, config, extractions, records);
  return {
    ...validation,
    records,
    proposals,
    pendingChecks: validation.valid ? [] : nextPendingChecks
  };
}

module.exports = { reviewAlignment, hasAffirmativeConfirmation, resolveReplyProposals };
