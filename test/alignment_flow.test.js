const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAlignmentFlow } = require('../alignment_flow');
const { reviewAlignment } = require('../alignment_review');

const BASE_SCHEMA = [
  { title: 'Vessel', mappedAs: ['vessel'] },
  { title: 'Equipment Class', mappedAs: ['class'] },
  { title: 'Maker', mappedAs: ['maker'] },
  { title: 'Model', mappedAs: ['model'] },
  { title: 'Data', mappedAs: ['date'] },
  { title: 'Motivação', mappedAs: ['motivation'] },
  { title: 'Executor', mappedAs: ['executor'] },
  { title: 'Método', mappedAs: ['method'] },
  { title: 'Axial Vertical', mappedAs: ['axial_vertical'] },
  { title: 'Axial Horizontal', mappedAs: ['axial_horizontal'] },
  { title: 'Radial Vertical', mappedAs: ['radial_vertical'] },
  { title: 'Radial Horizontal', mappedAs: ['radial_horizontal'] },
  { title: 'Coupling GAP', mappedAs: ['coupling_gap'] },
  { title: 'Comments', mappedAs: ['comments'] }
];

const REQUIRED_FIELDS = [
  { key: 'date', label: 'Data' },
  { key: 'motivation', label: 'Motivação' },
  { key: 'executor', label: 'Executor' },
  { key: 'method', label: 'Método' },
  { key: 'axial_vertical', label: 'Axial Vertical' },
  { key: 'axial_horizontal', label: 'Axial Horizontal' },
  { key: 'radial_vertical', label: 'Radial Vertical' },
  { key: 'radial_horizontal', label: 'Radial Horizontal' },
  { key: 'coupling_gap', label: 'Coupling GAP' }
];

function makeTranscript(draft, groupName = '') {
  return draft.messages.map((message, index) => ({
    n: index + 1,
    time: message.timestamp || '',
    sender: message.sender || '',
    text: String(message.text || '')
  }));
}

function fullMeasurementFields(msgIdx = 1, gap = '0.45 mm', gapMsgIdx = msgIdx) {
  const f = (value, message = msgIdx) => ({ value, message, quote: value });
  return {
    date: f('22/11/2026'),
    motivation: f('falha no acoplamento'),
    executor: f('navship'),
    method: f('laser'),
    axial_vertical: f('0.03 mm'),
    axial_horizontal: f('0.00 mm'),
    radial_vertical: f('-0.07 mm'),
    radial_horizontal: f('-0.02 mm'),
    ...(gap ? { coupling_gap: f(gap, gapMsgIdx) } : {})
  };
}

test('escolha e resposta sobrevivem a reinício e timeout sem reler o anexo ou duplicar gravação', async () => {
  let state = {};
  let time = 0;
  let reads = 0;
  let writes = 0;
  let firstValidation = true;
  const messages = [];
  const options = {
    now: () => time,
    store: { load: () => structuredClone(state), save: data => { state = structuredClone(data); } },
    listTabs: async () => ['MCP', 'Redutora'],
    readAttachment: async () => { reads++; return 'Leitura original'; },
    validate: async (_sock, draft) => {
      assert.equal(draft.tabTitle, 'Redutora');
      assert.equal(draft.messages[0].summary, 'Leitura original');
      if (firstValidation) {
        firstValidation = false;
        throw new Error('Tempo limite');
      }
      return draft.messages.some(message => message.reply)
        ? { valid: true, records: [{ vessel: 'Atlas' }] }
        : { valid: false, question: 'Qual é o número da redutora?' };
    },
    write: async () => { writes++; return { row: 5 }; },
    send: async (_sock, _group, text) => { messages.push(text); return `bot-${messages.length}`; }
  };
  let flow = createAlignmentFlow(options);
  flow.open({ id: 'draft', group: 'group', authorizedSender: 'sender', messages: [{ id: 'photo', text: '', attachment: {} }] });
  await flow.run({});
  assert.equal(reads, 0);
  const day = 86_400_000;
  time += 3 * day;
  flow = createAlignmentFlow(options);
  const answer = (text, id, quotedId) => flow.route({
    group: 'group', text, message: { id, text }, quotedId, authorized: () => true
  });
  assert.equal(answer('2', 'pick', 'bot-1'), true);
  await flow.run({});
  await flow.run({});
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.match(messages[1], /vou tentar novamente automaticamente/);

  time += 30_000;
  flow = createAlignmentFlow(options);
  await flow.run({});
  assert.equal(messages[2], 'Qual é o número da redutora?');
  assert.equal(writes, 0);
  time += 7 * day;
  assert.equal(answer('É a número dois.', 'reply', 'bot-3'), true);
  await Promise.all([flow.run({}), flow.run({})]);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.match(messages[3], /Linha: 5/);
});

test('QA #1: responder "sim" confirma identificação específica vinculada ao campo, à pergunta e à coleta certos com evidência, sem aceitar "sim" ambíguo', async () => {
  const config = {
    masterlist: [{ nome: 'DEBORAH KAY' }, { nome: 'BRAM ATLAS' }],
    taxonomy: [
      { vessel: 'DEBORAH KAY', 'equipment class': 'Propulsion Engine No.1', maker: 'CATERPILLAR INC.', model: 'C280_8' },
      { vessel: 'DEBORAH KAY', 'equipment class': 'Propulsion Engine No.2', maker: 'CATERPILLAR INC.', model: 'C280_8' }
    ],
    glossary: [
      { taxonomia: 'Propulsion Engine No.1', 'possiveis nomes': 'MCP' },
      { taxonomia: 'Propulsion Engine No.2', 'possiveis nomes': 'MCP' }
    ]
  };

  let state = {};
  const sent = [];
  const written = [];
  const flow = createAlignmentFlow({
    store: { load: () => structuredClone(state), save: data => { state = structuredClone(data); } },
    listTabs: async () => ['MCP - SHAFT'],
    readAttachment: async () => '',
    send: async (_sock, _group, text) => { sent.push(text); return `bot-${sent.length}`; },
    write: async (_draft, rec) => { written.push(rec); return { row: 7 }; },
    validate: async (_sock, draft) => reviewAlignment({
      draft,
      groupName: 'Comissionamento',
      config,
      schema: BASE_SCHEMA,
      requiredFields: REQUIRED_FIELDS,
      resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true }),
      gemini: {
        extract: async (session) => {
          const transcript = makeTranscript(session);
          const hasConfirmedKay = transcript.some(m => m.text.includes('Vessel: DEBORAH KAY'));
          const hasGap = transcript.findIndex(m => m.text.includes('0.45 mm'));
          const isAmbiguousEq = transcript[0].text.includes('MCP sem numero');
          return {
            transcript,
            result: {
              records: [{
                status: 'incomplete',
                vessel: hasConfirmedKay
                  ? { value: 'DEBORAH KAY', message: 2, quote: 'Vessel: DEBORAH KAY' }
                  : { value: 'Deborah Key', message: 1, quote: 'Deborah Key' },
                equipment: isAmbiguousEq
                  ? { value: 'MCP', message: 1, quote: 'MCP' }
                  : { value: 'MCP 01', message: 1, quote: 'MCP 01' },
                fields: fullMeasurementFields(1, hasGap !== -1 ? '0.45 mm' : '', hasGap + 1)
              }]
            }
          };
        },
        validateAlignment: async (ctx) => {
          if (!ctx.issues.length) return { valid: true, question: '' };
          if (ctx.issues.some(i => i.includes('Propulsion Engine No.1, Propulsion Engine No.2'))) {
            return { valid: false, question: 'É o Propulsion Engine No.1 ou Propulsion Engine No.2? E qual o Coupling GAP?' };
          }
          if (ctx.issues.some(i => i.includes('DEBORAH KAY'))) {
            return { valid: false, question: 'Não encontrei Deborah Key na Masterlist. Você quis dizer DEBORAH KAY? Informe também o Coupling GAP.' };
          }
          return { valid: false, question: ctx.issues.join(' ') };
        }
      }
    })
  });

  // Coleta A: typo Deborah Key + MCP 01 (falta Coupling GAP)
  const msg1Text = 'Deborah Key MCP 01 22/11/2026 falha no acoplamento navship laser 0.03 mm 0.00 mm -0.07 mm -0.02 mm';
  flow.open({ id: 'draft-a', group: 'g1', authorizedSender: 'u1', messages: [{ id: 'm1', text: msg1Text }] });
  // Coleta B concorrente no mesmo grupo com MCP ambíguo (No.1 ou No.2)
  const msgBText = 'Deborah Key MCP sem numero 22/11/2026 falha no acoplamento navship laser 0.03 mm 0.00 mm -0.07 mm -0.02 mm 0.45 mm';
  flow.open({ id: 'draft-b', group: 'g1', authorizedSender: 'u2', messages: [{ id: 'b1', text: msgBText }] });
  await flow.run({});

  // Seleciona categoria para ambas citando seus respectivos menus
  assert.equal(flow.route({ group: 'g1', quotedId: 'bot-1', text: '1', message: { id: 'pick-a', text: '1' }, authorized: () => true }), true);
  assert.equal(flow.route({ group: 'g1', quotedId: 'bot-2', text: '1', message: { id: 'pick-b', text: '1' }, authorized: () => true }), true);
  await flow.run({});

  const promptA = flow.get('draft-a').messageIds.at(-1);
  const promptB = flow.get('draft-b').messageIds.at(-1);

  // Em draft-b, a pergunta oferece DUAS classes concorrentes (No.1 ou No.2): responder "Sim" NÃO pode escolher nenhuma!
  assert.equal(flow.route({
    group: 'g1', quotedId: promptB, text: 'Sim',
    message: { id: 'reply-b1', text: 'Sim' }, authorized: () => true
  }), true);
  await flow.run({});
  assert.equal(written.length, 0);
  assert.equal(flow.get('draft-b').phase, 'reply');

  // Em draft-a, responder "Sim, Coupling GAP: 0.45 mm" confirma DEBORAH KAY com evidência vinculada a promptA e grava!
  assert.equal(flow.route({
    group: 'g1', quotedId: promptA, text: 'Sim, Coupling GAP: 0.45 mm',
    message: { id: 'reply-a1', text: 'Sim, Coupling GAP: 0.45 mm' }, authorized: () => true
  }), true);
  const storedReplyA = flow.get('draft-a').messages.at(-1);
  assert.equal(storedReplyA.promptId, promptA);
  assert.equal(storedReplyA.confirmedProposals?.[0]?.field, 'vessel');
  assert.equal(storedReplyA.confirmedProposals?.[0]?.value, 'DEBORAH KAY');

  await flow.run({});
  assert.equal(written.length, 1);
  assert.equal(written[0].vessel, 'DEBORAH KAY');
  assert.equal(written[0].class, 'Propulsion Engine No.1');
  assert.equal(written[0].maker, 'CATERPILLAR INC.');
  assert.equal(written[0].model, 'C280_8');
  assert.equal(written[0].coupling_gap, '0.45 mm');
  // Coleta B permanece isolada aguardando desambiguação do equipamento
  assert.equal(flow.get('draft-b').phase, 'reply');
});

test('QA #2 e #3: lacuna na Taxonomia (Navegantes Pride + Reduction Gear No.2) e divergência de Maker confirmada pelo usuário não travam', async () => {
  const config = {
    masterlist: [{ nome: 'NAVEGANTES PRIDE' }, { nome: 'DEBORAH KAY' }],
    taxonomy: [
      { vessel: 'DEBORAH KAY', 'equipment class': 'Propulsion Engine No.1', maker: 'CATERPILLAR INC.', model: 'C280_8' }
    ],
    glossary: [
      { taxonomia: 'Propulsion Engine No.1', 'possiveis nomes': 'MCP' }
    ]
  };

  // Cenário #2: NAVEGANTES PRIDE não tem Reduction Gear na Taxonomia nem no Glossário
  const baseText = 'NAVEGANTES PRIDE Caixa redutora de bombordo 22/11/2026 falha no acoplamento navship laser 0.03 mm 0.00 mm -0.07 mm -0.02 mm 0.45 mm';
  const geminiGap = {
    extract: async (session) => {
      const transcript = makeTranscript(session);
      const updated = transcript.findIndex(m => m.text.includes('Reduction Gear No.2'));
      return {
        transcript,
        result: {
          records: [{
            status: 'ready',
            vessel: { value: 'NAVEGANTES PRIDE', message: 1, quote: 'NAVEGANTES PRIDE' },
            equipment: updated !== -1
              ? { value: 'Reduction Gear No.2', message: updated + 1, quote: 'Reduction Gear No.2' }
              : { value: 'Caixa redutora de bombordo', message: 1, quote: 'Caixa redutora de bombordo' },
            fields: fullMeasurementFields(1)
          }]
        }
      };
    },
    validateAlignment: async (ctx) => ctx.issues.length
      ? { valid: false, question: 'Confirme a identificação exata da caixa redutora para registrar.' }
      : { valid: true, question: '' }
  };

  const draftGap1 = {
    id: 'gap-1', tabTitle: 'GEARBOX - SHAFT GEN',
    messages: [{ id: 'm1', text: baseText }]
  };
  const turn1 = await reviewAlignment({
    draft: draftGap1, groupName: 'Nav Pride', config, schema: BASE_SCHEMA,
    requiredFields: REQUIRED_FIELDS, gemini: geminiGap,
    resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true })
  });
  assert.equal(turn1.valid, false);
  assert.equal(turn1.pendingChecks.some(c => c.type === 'taxonomy_gap'), true);

  const draftGap2 = {
    ...draftGap1,
    pendingChecks: turn1.pendingChecks,
    messages: [...draftGap1.messages, { id: 'm2', text: 'Reduction Gear No.2', reply: true }]
  };
  const turn2 = await reviewAlignment({
    draft: draftGap2, groupName: 'Nav Pride', config, schema: BASE_SCHEMA,
    requiredFields: REQUIRED_FIELDS, gemini: geminiGap,
    resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true })
  });
  assert.equal(turn2.valid, true);
  assert.equal(turn2.records[0].vessel, 'NAVEGANTES PRIDE');
  assert.equal(turn2.records[0].equipment, 'Reduction Gear No.2');

  // Cenário #3: Maker informado "CAT" diverge de "CATERPILLAR INC." na Taxonomia
  const divText = 'DEBORAH KAY MCP 01 Maker: CAT 22/11/2026 falha no acoplamento navship laser 0.03 mm 0.00 mm -0.07 mm -0.02 mm 0.45 mm';
  const geminiDiv = {
    extract: async (session) => {
      const transcript = makeTranscript(session);
      return {
        transcript,
        result: {
          records: [{
            status: 'ready',
            vessel: { value: 'DEBORAH KAY', message: 1, quote: 'DEBORAH KAY' },
            equipment: { value: 'MCP 01', message: 1, quote: 'MCP 01' },
            fields: {
              ...fullMeasurementFields(1),
              maker: { value: 'CAT', message: 1, quote: 'CAT' }
            }
          }]
        }
      };
    },
    validateAlignment: async (ctx) => ctx.issues.length
      ? { valid: false, question: 'O Maker informado CAT diverge de CATERPILLAR INC. Qual fabricante devemos registrar?' }
      : { valid: true, question: '' }
  };

  const divTurn1 = await reviewAlignment({
    draft: { id: 'div-1', tabTitle: 'MCP - SHAFT', messages: [{ id: 'd1', text: divText }] },
    groupName: 'Deborah Kay', config, schema: BASE_SCHEMA,
    requiredFields: REQUIRED_FIELDS, gemini: geminiDiv,
    resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true })
  });
  assert.equal(divTurn1.valid, false);
  assert.equal(divTurn1.pendingChecks.some(c => c.type === 'divergence' && c.field === 'maker'), true);

  // Responder apenas "Sim" quando há dois fabricantes conflitantes na pergunta continua pedindo definição
  const divAmbiguous = await reviewAlignment({
    draft: {
      id: 'div-1', tabTitle: 'MCP - SHAFT', pendingChecks: divTurn1.pendingChecks,
      messages: [{ id: 'd1', text: divText }, { id: 'd2', text: 'Sim', reply: true }]
    },
    groupName: 'Deborah Kay', config, schema: BASE_SCHEMA,
    requiredFields: REQUIRED_FIELDS, gemini: geminiDiv,
    resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true })
  });
  assert.equal(divAmbiguous.valid, false);

  // Confirmar explicitamente "Confirmo CAT, motor substituído" aprova sem lançar "Validação ignorou pendências locais"
  const divConfirmed = await reviewAlignment({
    draft: {
      id: 'div-1', tabTitle: 'MCP - SHAFT', pendingChecks: divTurn1.pendingChecks,
      messages: [{ id: 'd1', text: divText }, { id: 'd3', text: 'Confirmo CAT, motor foi substituído a bordo', reply: true }]
    },
    groupName: 'Deborah Kay', config, schema: BASE_SCHEMA,
    requiredFields: REQUIRED_FIELDS, gemini: geminiDiv,
    resolve: async () => ({ target: { row: null, revision: 'r1', current: {} }, groupColumnAvailable: true })
  });
  assert.equal(divConfirmed.valid, true);
  assert.equal(divConfirmed.records[0].maker, 'CAT');
});

test('QA #4: mensagens enviadas com ou sem citação durante phase === validate são preservadas e revalidadas sem pergunta defasada', async () => {
  let state = {};
  let releaseFirstValidate;
  let validateCalls = 0;
  const sent = [];
  const written = [];

  const flow = createAlignmentFlow({
    store: { load: () => structuredClone(state), save: data => { state = structuredClone(data); } },
    listTabs: async () => ['MCP - SHAFT'],
    readAttachment: async () => ' Medições lidas',
    send: async (_sock, _group, text) => { sent.push(text); return `bot-${sent.length}`; },
    write: async (_draft, rec) => { written.push(rec); return { row: 9 }; },
    validate: async (_sock, draft) => {
      validateCalls++;
      if (validateCalls === 1) {
        await new Promise(resolve => { releaseFirstValidate = resolve; });
        return { valid: false, question: 'Faltam Coupling GAP e Executor.' };
      }
      const combined = draft.messages.map(m => m.text).join('\n');
      assert.match(combined, /Coupling GAP: 0\.45 mm/);
      assert.match(combined, /Executor: Navship/);
      return { valid: true, records: [{ vessel: 'BRAM Atlas', gap: '0.45 mm', executor: 'Navship' }] };
    }
  });

  flow.open({ id: 'race', group: 'g', authorizedSender: 'u1', messages: [{ id: 'm1', text: 'BRAM Atlas MCP 1', attachment: {} }] });
  await flow.run({});
  assert.equal(flow.route({ group: 'g', quotedId: 'bot-1', text: '1', message: { id: 'pick', text: '1' }, authorized: () => true }), true);

  const runningTask = flow.run({});
  // Aguarda entrar em validate
  while (!releaseFirstValidate) await new Promise(r => setTimeout(r, 5));

  // Enquanto o Gemini processa, usuário envia uma resposta citando o bot e um complemento sem citação
  assert.equal(flow.route({
    group: 'g', quotedId: 'bot-1', text: 'Coupling GAP: 0.45 mm',
    message: { id: 'm2', text: 'Coupling GAP: 0.45 mm' }, isSupplement: true, authorized: () => true
  }), true);
  assert.equal(flow.route({
    group: 'g', text: 'Executor: Navship',
    message: { id: 'm3', text: 'Executor: Navship' }, isSupplement: true,
    authorized: () => true, canAnswerUnquoted: () => true
  }), true);

  releaseFirstValidate();
  await runningTask;

  assert.equal(validateCalls, 2);
  assert.equal(written.length, 1);
  // Nenhuma pergunta defasada foi enviada: apenas menu (bot-1) e confirmação de gravação (bot-2)
  assert.equal(sent.length, 2);
  assert.match(sent[1], /Linha: 9/);
});

test('QA #6, #7, #8 e #10: seleção flexível sem interceptar conversa comum, resposta com @bot, troca multiline de categoria, cancelamento e poda', async () => {
  let state = {};
  let cleaned = 0;
  const sent = [];
  const flow = createAlignmentFlow({
    store: { load: () => structuredClone(state), save: data => { state = structuredClone(data); } },
    listTabs: async () => ['MCP - SHAFT', 'GEARBOX - SHAFT GEN', 'MCP - AUX'],
    readAttachment: async (_sock, draft) => `Resumo para ${draft.tabTitle}`,
    send: async (_sock, _group, text) => { sent.push(text); return `bot-${sent.length}`; },
    onComplete: (draft) => { if (draft.messages.some(m => m.attachment)) cleaned++; },
    validate: async (_sock, draft) => {
      const allText = draft.messages.map(m => m.text).join('\n');
      return allText.includes('Coupling GAP: 0.45 mm') && draft.tabTitle === 'GEARBOX - SHAFT GEN'
        ? { valid: true, records: [{ vessel: 'Atlas' }] }
        : { valid: false, question: 'Qual o Coupling GAP? Se necessário use Categoria: nome.' };
    },
    write: async () => ({ row: 12 })
  });

  flow.open({ id: 'd1', group: 'g', authorizedSender: 'u1', messages: [{ id: 'm1', text: 'inicio', attachment: {} }] });
  await flow.run({});

  // #6: Conversa comum iniciada por número ou mensagem de outra pessoa não é interceptada
  assert.equal(flow.route({
    group: 'g', text: '10 minutos para chegar a bordo',
    message: { id: 'chat-1', text: '10 minutos para chegar a bordo' },
    authorized: () => true, canAnswerUnquoted: () => false, isSameRequester: () => false
  }), null);
  assert.equal(flow.route({
    group: 'g', text: '10 minutos para chegar a bordo',
    message: { id: 'chat-2', text: '10 minutos para chegar a bordo' },
    authorized: () => true, canAnswerUnquoted: () => true, isSameRequester: () => true
  }), null);

  // #6: Prefixo ambíguo ("MCP" bate em 2 abas) orienta o usuário; número + título copiado do menu ("1. MCP - SHAFT") funciona
  const amb = flow.route({
    group: 'g', text: 'MCP', message: { id: 'amb', text: 'MCP' },
    authorized: () => true, canAnswerUnquoted: () => true
  });
  assert.match(amb, /mais de uma categoria/);

  assert.equal(flow.route({
    group: 'g', text: '1. MCP - SHAFT', message: { id: 'pick-full', text: '1. MCP - SHAFT' },
    authorized: () => true, canAnswerUnquoted: () => true
  }), true);
  await flow.run({});
  assert.equal(flow.get('d1').phase, 'reply');
  assert.equal(flow.get('d1').messages[0].summary, 'Resumo para MCP - SHAFT');

  // #7 e #8: Responder marcando @bot em duas linhas ("@bot Categoria: Gearbox\nCoupling GAP: 0.45 mm")
  // não abre coleta duplicada, troca a categoria por termo único ("Gearbox"), relê o anexo para a nova aba e preserva o campo!
  assert.equal(flow.route({
    group: 'g', mentioned: true,
    text: '@bot Categoria: Gearbox\nCoupling GAP: 0.45 mm',
    message: { id: 'multi-switch', text: 'Categoria: Gearbox\nCoupling GAP: 0.45 mm' },
    authorized: () => true,
    canAnswerUnquoted: () => true,
    isSameRequester: () => true,
    isNewAlignmentIntent: false
  }), true);
  await flow.run({});
  assert.equal(flow.get('d1').phase, 'done');
  assert.equal(cleaned, 1);
  assert.match(sent.at(-1), /GEARBOX - SHAFT GEN.*Linha: 12/);

  // #10: Cancelar coleta aberta sem gravação libera mídia e poda mantém no máximo 500 concluídos sem apagar coleta aberta
  for (let i = 0; i < 505; i++) {
    flow.open({ id: `done-${i}`, group: 'g', authorizedSender: 'u1', messages: [], phase: 'done', doneAt: i });
  }
  flow.open({ id: 'open-cancel', group: 'g', authorizedSender: 'u1', messages: [{ id: 'att', text: '', attachment: {} }] });
  await flow.run({});
  assert.equal(Object.values(state).filter(d => d.phase === 'done').length, 500);
  assert.ok(state['open-cancel']);

  const cancelReply = flow.route({
    group: 'g', quotedId: flow.get('open-cancel').messageIds.at(-1),
    text: 'Cancelar', message: { id: 'c1', text: 'Cancelar' }, authorized: () => true
  });
  assert.equal(cancelReply, 'Coleta de alinhamento cancelada.');
  assert.equal(cleaned, 2);
});
