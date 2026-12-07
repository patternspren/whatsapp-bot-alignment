const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { recordHistory } = require('../alignment_history');

const REALISTIC_GROUPS = [
  'Drive Machine', '', '', '', '',
  'Histórico', '', '', '', '', '', '', '', '',
  'Pés de fixação',
  'Tolerâncias', '', '',
  'Coupling',
  'Máquina Estacionária', '', '', '',
  'Reference'
];

const REALISTIC_HEADERS = [
  'Vessel', 'Equipment / Tag', 'Equipment Class', 'Maker', 'Model',
  'Data', 'Motivação', 'Executor', 'Método',
  'Axial Vertical', 'Axial Horizontal', 'Radial Vertical', 'Radial Horizontal', 'Coupling GAP',
  'Padrão',
  'Axial Tolerance', 'Radial Tolerance', 'Coupling GAP Tolerance',
  'Maker/Model',
  'Equipment Class', 'Maker', 'Model', 'Document',
  'Comments'
];
REALISTIC_GROUPS.splice(20, 0, '');
REALISTIC_HEADERS.splice(20, 0, 'Nome do grupo whatsapp');

function createRealisticModelSheet(initialDataRows = []) {
  const rows = [
    [...REALISTIC_GROUPS],
    [...REALISTIC_HEADERS],
    ...initialDataRows.map(row => {
      const padded = [...row];
      padded.splice(20, 0, '');
      while (padded.length < REALISTIC_HEADERS.length) padded.push('');
      return padded;
    })
  ];

  const colToIndex = col => {
    let idx = 0;
    for (const ch of col) idx = idx * 26 + (ch.charCodeAt(0) - 64);
    return idx - 1;
  };
  const indexToCol = idx => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const configTabs = {
    Taxonomia: [['Taxonomia'], ['Motor Diesel'], ['Propulsor'], ['Gerador']],
    Glossario: [['Termo', 'Significado'], ['MCP', 'Motor de Combustão Principal'], ['DG', 'Diesel Generator'], ['Bordo', 'Lado da embarcação']],
    'Configurações': [['Maquina a ser alinhada / Drive Machine'], ['Motor Diesel / Gerador']],
    masterlist: [['', 'Navio'], ['Nome', 'Operação'], ['BRAM Atlas', 'PSV'], ['BRAM Breeze', 'PSV']]
  };

  const state = {
    failNextAppend: null,
    failNextBatchUpdate: null,
    corruptNextAppend: false,
    writes: []
  };

  const sheets = {
    spreadsheets: {
      get: async ({ spreadsheetId }) => {
        if (spreadsheetId === 'config-id') {
          return { data: { sheets: Object.keys(configTabs).map(title => ({ properties: { title } })) } };
        }
        return { data: { sheets: [{ properties: { title: 'Modelo alinhamento' } }] } };
      },
      values: {
        get: async ({ spreadsheetId, range }) => {
          if (spreadsheetId === 'config-id') {
            const tabMatch = range.match(/^'([^']+)'!/);
            const tabName = tabMatch ? tabMatch[1].replace(/''/g, "'") : '';
            return { data: { values: (configTabs[tabName] || []).map(r => [...r]) } };
          }
          if (range.endsWith('!A1:ZZ2')) {
            return { data: { values: rows.slice(0, 2).map(r => [...r]) } };
          }
          return { data: { values: rows.map(r => [...r]) } };
        },
        append: async ({ range, valueInputOption, insertDataOption, requestBody }) => {
          assert.equal(valueInputOption, 'RAW');
          assert.equal(insertDataOption, 'INSERT_ROWS');
          if (state.failNextAppend) {
            const err = state.failNextAppend;
            state.failNextAppend = null;
            throw err;
          }
          const startColMatch = range.match(/!([A-Z]+)\d+/);
          const startCol = startColMatch ? colToIndex(startColMatch[1]) : 0;
          const newRow = Array(REALISTIC_HEADERS.length).fill('');
          const incoming = requestBody.values[0];
          for (let i = 0; i < incoming.length; i += 1) {
            newRow[startCol + i] = incoming[i];
          }
          if (state.corruptNextAppend) {
            state.corruptNextAppend = false;
            newRow[9] = 'VALOR_CORROMPIDO';
          }
          rows.push(newRow);
          state.writes.push({ type: 'append', row: rows.length });
          const startLetter = indexToCol(startCol);
          const endLetter = indexToCol(startCol + incoming.length - 1);
          return {
            data: {
              updates: {
                updatedRange: `'Modelo alinhamento'!${startLetter}${rows.length}:${endLetter}${rows.length}`
              }
            }
          };
        },
        batchUpdate: async ({ requestBody }) => {
          assert.equal(requestBody.valueInputOption, 'RAW');
          if (state.failNextBatchUpdate) {
            const err = state.failNextBatchUpdate;
            state.failNextBatchUpdate = null;
            throw err;
          }
          state.writes.push({ type: 'batchUpdate', count: requestBody.data.length });
          for (const item of requestBody.data) {
            const match = item.range.match(/!([A-Z]+)(\d+)$/);
            assert.ok(match, `Range inválido: ${item.range}`);
            const col = colToIndex(match[1]);
            const row = Number(match[2]) - 1;
            while (rows[row].length <= col) rows[row].push('');
            rows[row][col] = item.values[0][0];
          }
        }
      }
    }
  };

  return {
    sheets,
    rows,
    state,
    cell: (rowNum, colIndex) => rows[rowNum - 1]?.[colIndex >= 20 ? colIndex + 1 : colIndex]
  };
}

function bootRealisticBot({ env = {}, fetchHandler, sheetModel, downloadMediaMessageOverride = null, autoSelect = true }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-qa-'));
  const model = sheetModel || createRealisticModelSheet();
  const sentMessages = [];
  const pendingSelections = [];
  const lastSender = new Map();
  const consoleErrors = [];
  let seq = 0;
  const origFetch = global.fetch;
  global.fetch = fetchHandler;

  const sock = {
    user: { id: '5511999990000:1@s.whatsapp.net', lid: '999888777:2@lid' },
    groupMetadata: async (jid) => ({
      subject: jid.includes('breeze') ? 'BRAM Breeze' : 'BRAM Atlas'
    }),
    sendMessage: async (group, message) => {
      seq += 1;
      const id = `bot-msg-${seq}`;
      if (autoSelect && /Se a lista interativa não aparecer/.test(message.text || '')) { /* alternativa de seleção */ }
      else if (autoSelect && message.sections) pendingSelections.push({group, rowId:message.sections[0].rows[0].rowId});
      else sentMessages.push({ group, id, ...message });
      return { key: { id, remoteJid: group } };
    },
    relayMessage: async (group, message, options) => {
      const list = message.listMessage;
      const display = {text:list.description, sections:list.sections};
      if (autoSelect) pendingSelections.push({group, rowId:list.sections[0].rows[0].rowId});
      else sentMessages.push({group, id:options.messageId, ...display});
    },
    updateMediaMessage: async (msg) => msg
  };

  const fakeBaileys = {
    generateWAMessageFromContent: (group, message) => ({key:{id:`list-${++seq}`,remoteJid:group},message}),
    default: () => ({
      ...sock,
      ev: { on() {}, removeAllListeners() {} },
      end() {}
    }),
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
    DisconnectReason: { loggedOut: 401 },
    downloadMediaMessage: downloadMediaMessageOverride || (async (msg) => Buffer.from(msg._mockBuffer || 'mock-media'))
  };

  const repoRoot = path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
  const endMarker = "console.log('Iniciando coletor silencioso de mensagens de alinhamento...');";
  const cut = source.indexOf(endMarker);
  assert.ok(cut > 0);

  const timers = [];
  const context = {
    require: (name) => {
      if (name === '@whiskeysockets/baileys') return fakeBaileys;
      if (name === 'qrcode-terminal') return { generate() {} };
      if (name === 'pino') return () => ({});
      if (name === 'googleapis') {
        return {
          google: {
            options() {},
            auth: { GoogleAuth: class {} },
            sheets: () => model.sheets
          }
        };
      }
      if (name.startsWith('./')) return require(path.join(repoRoot, name));
      return require(name);
    },
    __dirname: tmpDir,
    Buffer,
    process: {
      env: {
        SPREADSHEET_ID: 'records-id',
        CONFIG_SPREADSHEET_ID: 'config-id',
        GEMINI_API_KEY: 'test-gemini-key',
        GEMINI_CONVERSATION_ENABLED: 'true',
        GEMINI_MODEL: 'gemini-test-model',
        ...env
      },
      on() {},
      exit() {},
      argv: ['node', 'index.js']
    },
    console: { log() {}, warn() {}, error: (...args) => consoleErrors.push(args.join(' ')) },
    fetch: fetchHandler,
    setInterval: () => ({ unref() {} }),
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timers.push(timer);
      return timer;
    },
    clearTimeout,
    Date
  };

  vm.runInNewContext(
    source.slice(0, cut) + '\nthis.handle = handleMessage; this.tracker = alignmentTracker; this.setSock = s => { activeSock = s; }; this.confirmations = confirmations;',
    context
  );
  context.setSock(sock);

  async function choosePending() {
    while (pendingSelections.length) {
      const {group, rowId} = pendingSelections.shift();
      await context.handle(sock, {key:{remoteJid:group,id:`selection-${++seq}`,participant:lastSender.get(group) || 'user@s.whatsapp.net'},
        message:{listResponseMessage:{singleSelectReply:{selectedRowId:rowId}}}});
    }
  }

  return {
    tmpDir,
    sock,
    sentMessages,
    consoleErrors,
    model,
    confirmations: context.confirmations,
    handle: async (msg) => { lastSender.set(msg.key.remoteJid, msg.key.participant); await context.handle(sock, msg); await choosePending(); },
    tick: async () => { await context.tracker.tick(); await choosePending(); },
    readPending: () => {
      const p = path.join(tmpDir, 'pending-alignment.jsonl');
      if (!fs.existsSync(p)) return [];
      return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    cleanup: () => {
      global.fetch = origFetch;
      for (const timer of timers) clearTimeout(timer);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

const geminiJsonResponse = (obj) => ({
  ok: true,
  json: async () => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }]
  })
});

function numericSelectionBot({twoRecords = false, shortHeaders = false} = {}) {
  const model = createRealisticModelSheet();
  if (shortHeaders) {
    model.rows[0] = ['Drive Machine', '', 'Histórico', 'Reference'];
    model.rows[1] = ['Vessel', 'Equipment / Tag', 'Data', 'Comments'];
  }
  const originalGet = model.sheets.spreadsheets.get;
  model.sheets.spreadsheets.get = args => args.spreadsheetId === 'config-id'
    ? originalGet(args) : Promise.resolve({data:{sheets:['MCP','Shaft gen - redutora '].map(title => ({properties:{title}}))}});
  const ranges = [];
  const append = model.sheets.spreadsheets.values.append;
  model.sheets.spreadsheets.values.append = async args => { ranges.push(args.range); return append(args); };
  const bot = bootRealisticBot({sheetModel:model, autoSelect:false, fetchHandler:async (_url, options) => {
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    if (!prompt.includes('Extraia um registro')) return geminiJsonResponse({decision:'related'});
    return geminiJsonResponse({records:(twoRecords ? ['MCP 1','MCP 2'] : ['MCP 1']).map(equipment => ({
      status:'incomplete', vessel:{value:'BRAM Atlas',message:1,quote:'BRAM Atlas'},
      equipment:{value:equipment,message:1,quote:equipment},fields:{}
    }))});
  }});
  const group='numerico@g.us', participant='user@s.whatsapp.net';
  const start = () => bot.handle({key:{remoteJid:group,id:'start',participant},messageTimestamp:Math.floor(Date.now()/1000),
    message:{extendedTextMessage:{text:'@bot BRAM Atlas MCP 1 MCP 2',contextInfo:{mentionedJid:['5511999990000@s.whatsapp.net']}}}});
  const reply = (text, id, quoted) => bot.handle({key:{remoteJid:group,id,participant},message:{extendedTextMessage:{
    text, contextInfo:quoted ? {stanzaId:quoted} : {}
  }}});
  return {model,bot,ranges,start,reply};
}

test('respostas citadas aceitam menção, pontuação e nomes de opção', async () => {
  for (const [text, expected] of [['@5511999990000 1.', "'MCP'!"], ['Aba 2', "'Shaft gen - redutora '!"], ['Opção 1', "'MCP'!"], ['#1', "'MCP'!"]]) {
    const h = numericSelectionBot();
    try {
      await h.start();
      const fallback = h.bot.sentMessages.find(m => /Se a lista interativa/.test(m.text || ''));
      await h.reply(text, 'choice', fallback.id);
      assert.equal(h.model.rows.length,3, text);
      assert.ok(h.ranges[0].startsWith(expected), text);
    } finally { h.bot.cleanup(); }
  }
});

test('resposta sem citação seleciona a única escolha aberta', async () => {
  const h = numericSelectionBot();
  try {
    await h.start();
    await h.reply('2', 'choice');
    assert.equal(h.model.rows.length,3);
    assert.ok(h.ranges[0].startsWith("'Shaft gen - redutora '!"));
  } finally { h.bot.cleanup(); }
});

test('resposta sem citação com duas escolhas abertas pede referência', async () => {
  const h = numericSelectionBot({twoRecords:true});
  try {
    await h.start();
    assert.equal(h.bot.sentMessages.filter(m => /Se a lista interativa/.test(m.text || '')).length,2);
    await h.reply('1', 'choice');
    assert.equal(h.model.rows.length,2);
    assert.match(h.bot.sentMessages.at(-1).text,/mais de uma escolha de aba.*Responder/);
  } finally { h.bot.cleanup(); }
});

test('número fora do intervalo avisa e permite nova tentativa', async () => {
  const h = numericSelectionBot();
  try {
    await h.start();
    const fallback = h.bot.sentMessages.find(m => /Se a lista interativa/.test(m.text || ''));
    await h.reply('0', 'zero', fallback.id);
    assert.match(h.bot.sentMessages.at(-1).text,/entre 1 e 2/);
    await h.reply('3', 'high');
    assert.match(h.bot.sentMessages.at(-1).text,/entre 1 e 2/);
    assert.equal(h.model.rows.length,2);
    await h.reply('1', 'valid');
    assert.equal(h.model.rows.length,3);
  } finally { h.bot.cleanup(); }
});

test('aba com cabeçalho curto grava o nome do grupo em U', async () => {
  const h = numericSelectionBot({shortHeaders:true});
  try {
    await h.start();
    await h.reply('1', 'choice');
    assert.equal(h.model.rows.length,3);
    assert.equal(h.model.rows[2][20], 'BRAM Atlas');
  } finally { h.bot.cleanup(); }
});

test('seleção interativa antecede gravação e mantém a aba e o grupo nas correções', async () => {
  const model = createRealisticModelSheet();
  const tabs = Array.from({length:15}, (_, i) => i === 10 ? 'Shaft gen - redutora ' : `Aba ${i + 1}`);
  const originalGet = model.sheets.spreadsheets.get;
  model.sheets.spreadsheets.get = async args => args.spreadsheetId === 'config-id'
    ? originalGet(args) : {data:{sheets:tabs.map(title => ({properties:{title}}))}};
  const ranges = [];
  const originalAppend = model.sheets.spreadsheets.values.append;
  const originalBatch = model.sheets.spreadsheets.values.batchUpdate;
  model.sheets.spreadsheets.values.append = async args => { ranges.push(args.range); return originalAppend(args); };
  model.sheets.spreadsheets.values.batchUpdate = async args => { ranges.push(...args.requestBody.data.map(x=>x.range)); return originalBatch(args); };
  const bot = bootRealisticBot({sheetModel:model, autoSelect:false, fetchHandler:async (_url, options) => {
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    if (prompt.includes('Extraia um registro')) return geminiJsonResponse({records:[{
      status:'incomplete', vessel:{value:'BRAM Atlas',message:1,quote:'BRAM Atlas'},
      equipment:{value:'MCP 1',message:1,quote:'MCP 1'}, fields:{}
    }]});
    return geminiJsonResponse({decision:'related'});
  }});
  const group = 'grupo-atlas@g.us', participant = '5521911112222@s.whatsapp.net';
  try {
    await bot.handle({key:{remoteJid:group,id:'m1',participant},messageTimestamp:Math.floor(Date.now()/1000),
      message:{extendedTextMessage:{text:'@bot BRAM Atlas MCP 1',contextInfo:{mentionedJid:['5511999990000@s.whatsapp.net']}}}});
    assert.equal(model.rows.length,2);
    const lists = bot.sentMessages.filter(m => m.sections);
    assert.equal(lists.length,2);
    assert.deepEqual(lists.map(m => m.sections[0].rows.length),[10,5]);
    assert.match(lists[1].text,/Shaft gen - redutora/);
    const rowId = lists[1].sections[0].rows[0].rowId;
    await bot.handle({key:{remoteJid:'outro@g.us',id:'foreign',participant},message:{listResponseMessage:{singleSelectReply:{selectedRowId:rowId}}}});
    assert.equal(model.rows.length,2);
    const fallback = bot.sentMessages.find(m => /Se a lista interativa/.test(m.text || ''));
    await bot.handle({key:{remoteJid:group,id:'sel',participant},message:{extendedTextMessage:{text:'11',contextInfo:{stanzaId:fallback.id}}}});
    assert.equal(model.rows.length,3);
    await bot.handle({key:{remoteJid:group,id:'sel',participant},message:{listResponseMessage:{singleSelectReply:{selectedRowId:rowId}}}});
    assert.equal(model.rows.length,3);
    assert.equal(model.rows[2][20],'BRAM Atlas');
    assert.ok(ranges.every(r => r.startsWith("'Shaft gen - redutora '!")));
    const review = bot.sentMessages.at(-1);
    await bot.handle({key:{remoteJid:group,id:'corr',participant},message:{extendedTextMessage:{text:'Executor: Navship',contextInfo:{stanzaId:review.id}}}});
    assert.equal(model.rows.length,3);
    assert.equal(model.cell(3,7),'Navship');
    assert.ok(ranges.every(r => r.startsWith("'Shaft gen - redutora '!")));
  } finally { bot.cleanup(); }
});

test('ausência do nome do grupo não inventa valor na coluna U', async () => {
  const model = createRealisticModelSheet();
  const bot = bootRealisticBot({sheetModel:model, autoSelect:false, fetchHandler:async (_url, options) => {
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    if (prompt.includes('Extraia um registro')) return geminiJsonResponse({records:[{
      status:'incomplete', vessel:{value:'BRAM Atlas',message:1,quote:'BRAM Atlas'},
      equipment:{value:'MCP 1',message:1,quote:'MCP 1'}, fields:{}
    }]});
    return geminiJsonResponse({decision:'related'});
  }});
  bot.sock.groupMetadata = async () => { throw new Error('indisponível'); };
  bot.sock.relayMessage = async () => { throw new Error('lista indisponível'); };
  const group='unknown@g.us', participant='user@s.whatsapp.net';
  try {
    await bot.handle({key:{remoteJid:group,id:'m1',participant},messageTimestamp:Math.floor(Date.now()/1000),
      message:{extendedTextMessage:{text:'@bot BRAM Atlas MCP 1',contextInfo:{mentionedJid:['5511999990000@s.whatsapp.net']}}}});
    const fallback=bot.sentMessages.find(m=>/Se a lista interativa/.test(m.text || ''));
    assert.ok(fallback);
    await bot.handle({key:{remoteJid:group,id:'selection',participant},message:{extendedTextMessage:{text:'1',contextInfo:{stanzaId:fallback.id}}}});
    assert.equal(model.rows.length,3);
    assert.equal(model.rows[2][20],'');
    assert.match(bot.sentMessages.at(-1).text,/não atualizei a coluna U/);
  } finally { bot.cleanup(); }
});

test('dados recebidos antes da escolha permanecem na solicitação', async () => {
  const model = createRealisticModelSheet();
  const bot = bootRealisticBot({sheetModel:model, autoSelect:false, fetchHandler:async (_url, options) => {
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    if (prompt.includes('Extraia um registro')) return geminiJsonResponse({records:[{
      status:'incomplete', vessel:{value:'BRAM Atlas',message:1,quote:'BRAM Atlas'},
      equipment:{value:'MCP 1',message:1,quote:'MCP 1'},
      fields:prompt.includes('Equipe Navship') ? {executor:{value:'Equipe Navship',message:2,quote:'Equipe Navship'}} : {}
    }]});
    return geminiJsonResponse({decision:'related'});
  }});
  const group='multi@g.us', participant='user@s.whatsapp.net', timestamp=Math.floor(Date.now()/1000);
  try {
    await bot.handle({key:{remoteJid:group,id:'m1',participant},messageTimestamp:timestamp,
      message:{extendedTextMessage:{text:'@bot BRAM Atlas MCP 1',contextInfo:{mentionedJid:['5511999990000@s.whatsapp.net']}}}});
    const list=bot.sentMessages.find(m=>m.sections);
    await bot.handle({key:{remoteJid:group,id:'m2',participant},messageTimestamp:timestamp+1,message:{conversation:'Executor: Equipe Navship'}});
    assert.equal(model.rows.length,2);
    await bot.handle({key:{remoteJid:group,id:'selection',participant},message:{listResponseMessage:{singleSelectReply:{selectedRowId:list.sections[0].rows[0].rowId}}}});
    assert.equal(model.rows.length,3);
    assert.equal(model.cell(3,7),'Equipe Navship');
  } finally { bot.cleanup(); }
});

test('coluna U com outro cabeçalho bloqueia a gravação', async () => {
  const model = createRealisticModelSheet();
  model.rows[1][20] = 'Outro campo';
  const bot = bootRealisticBot({sheetModel:model, autoSelect:false, fetchHandler:async (_url, options) => {
    const prompt=JSON.parse(options.body).contents[0].parts[0].text;
    return prompt.includes('Extraia um registro') ? geminiJsonResponse({records:[{
      status:'incomplete',vessel:{value:'BRAM Atlas',message:1,quote:'BRAM Atlas'},
      equipment:{value:'MCP 1',message:1,quote:'MCP 1'},fields:{}
    }]}) : geminiJsonResponse({decision:'related'});
  }});
  const group='occupied@g.us', participant='user@s.whatsapp.net';
  try {
    await bot.handle({key:{remoteJid:group,id:'m1',participant},messageTimestamp:Math.floor(Date.now()/1000),
      message:{extendedTextMessage:{text:'@bot BRAM Atlas MCP 1',contextInfo:{mentionedJid:['5511999990000@s.whatsapp.net']}}}});
    const list=bot.sentMessages.find(m=>m.sections);
    await bot.handle({key:{remoteJid:group,id:'selection',participant},message:{listResponseMessage:{singleSelectReply:{selectedRowId:list.sections[0].rows[0].rowId}}}});
    assert.equal(model.rows.length,2);
    assert.ok(bot.sentMessages.some(m=>/coluna U desta aba está ocupada/.test(m.text || '')));
  } finally { bot.cleanup(); }
});

test('QA realista 1: fluxo completo em 24 colunas com gravação imediata, atualização sem/com citação, títulos repetidos, encerramento e auditoria célula a célula', async () => {
  const group = 'grupo-atlas@g.us';
  const requester = '5521911112222@s.whatsapp.net';
  const isabela = '5521988887777@s.whatsapp.net';
  const model = createRealisticModelSheet();

  const bot = bootRealisticBot({
    sheetModel: model,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) {
        return geminiJsonResponse({ decision: 'unrelated' });
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: {
              equipment_class: { value: 'Motor Diesel', message: 1, quote: 'Motor Diesel' },
              maker: { value: 'Wartsila', message: 1, quote: 'Wartsila' },
              stationary_equipment_class: { value: 'Propulsor', message: 1, quote: 'Propulsor' },
              stationary_maker: { value: 'Rolls-Royce', message: 1, quote: 'Rolls-Royce' },
              date: { value: '22/11/2026', message: 1, quote: '22/11/2026' },
              method: { value: 'Laser', message: 1, quote: 'Laser' },
              axial_vertical: { value: '-0,05 mm', message: 1, quote: '-0,05 mm' }
            }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });

  try {
    const ts = Math.floor(Date.now() / 1000);
    await bot.handle({
      key: { remoteJid: group, id: 'msg-1', participant: requester },
      messageTimestamp: ts,
      message: {
        extendedTextMessage: {
          text: '@bot BRAM Atlas MCP 1 Motor Diesel Wartsila Propulsor Rolls-Royce 22/11/2026 Laser Axial Vertical: -0,05 mm',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    });

    // Gravação imediata parcial na linha 3 + cobrança dos 6 obrigatórios faltantes
    assert.equal(model.rows.length, 3);
    assert.equal(bot.sentMessages.length, 1);
    assert.match(bot.sentMessages[0].text, /Dados recebidos gravados na nova linha 3/);
    assert.match(bot.sentMessages[0].text, /- Motivação/);
    assert.match(bot.sentMessages[0].text, /- Executor/);
    assert.match(bot.sentMessages[0].text, /- Coupling GAP/);
    assert.equal(model.cell(3, 3), 'Wartsila');
    assert.equal(model.cell(3, 20), 'Rolls-Royce');

    // Outra participante do grupo envia atualização/correção SEM citar a mensagem (1 alinhamento aberto)
    await bot.handle({
      key: { remoteJid: group, id: 'corr-no-quote', participant: isabela },
      messageTimestamp: ts + 15,
      message: {
        conversation: [
          'Axial Vertical: -0,02 mm',
          'Maker (Drive Machine): WEG',
          'Maker (Máquina Estacionária): ABB',
          'Motivação: Preventiva',
          'Executor: Navship'
        ].join('\n')
      }
    });

    assert.equal(model.rows.length, 3, 'Deve atualizar a mesma linha 3');
    assert.equal(bot.sentMessages.length, 2);
    assert.match(bot.sentMessages[1].text, /Dados atualizados na linha 3/);
    assert.doesNotMatch(bot.sentMessages[1].text, /- Motivação/);
    assert.doesNotMatch(bot.sentMessages[1].text, /- Executor/);
    assert.match(bot.sentMessages[1].text, /- Axial Horizontal/);
    assert.match(bot.sentMessages[1].text, /- Radial Vertical/);
    assert.match(bot.sentMessages[1].text, /- Radial Horizontal/);
    assert.match(bot.sentMessages[1].text, /- Coupling GAP/);

    // Participante responde citando a última mensagem e preenche os 4 campos finais
    await bot.handle({
      key: { remoteJid: group, id: 'corr-final', participant: isabela },
      messageTimestamp: ts + 30,
      message: {
        extendedTextMessage: {
          text: [
            'Axial Horizontal: +0,01 mm',
            'Radial Vertical: 0,02 mm',
            'Radial Horizontal: -0,01 mm',
            'Coupling GAP: 28,15 mm'
          ].join('\n'),
          contextInfo: { stanzaId: bot.sentMessages[1].id }
        }
      }
    });

    assert.equal(model.rows.length, 3);
    assert.equal(bot.sentMessages.length, 3);
    assert.match(bot.sentMessages[2].text, /Dados atualizados na linha 3/);
    assert.match(bot.sentMessages[2].text, /Todos os campos obrigatórios foram preenchidos!/);

    // Auditoria célula a célula das 24 colunas da linha 3
    assert.equal(model.cell(3, 0), 'BRAM Atlas', 'Vessel');
    assert.equal(model.cell(3, 1), 'MCP 1', 'Equipment / Tag');
    assert.equal(model.cell(3, 2), 'Motor Diesel', 'Equipment Class (Drive)');
    assert.equal(model.cell(3, 3), 'WEG', 'Maker (Drive)');
    assert.equal(model.cell(3, 4), 'não informado', 'Model (Drive)');
    assert.equal(model.cell(3, 5), '22/11/2026', 'Data');
    assert.equal(model.cell(3, 6), 'Preventiva', 'Motivação');
    assert.equal(model.cell(3, 7), 'Navship', 'Executor');
    assert.equal(model.cell(3, 8), 'Laser', 'Método');
    assert.equal(model.cell(3, 9), '-0.02 mm', 'Axial Vertical');
    assert.equal(model.cell(3, 10), '+0.01 mm', 'Axial Horizontal');
    assert.equal(model.cell(3, 11), '0.02 mm', 'Radial Vertical');
    assert.equal(model.cell(3, 12), '-0.01 mm', 'Radial Horizontal');
    assert.equal(model.cell(3, 13), '28,15 mm', 'Coupling GAP');
    assert.equal(model.cell(3, 14), 'não informado', 'Padrão');
    assert.equal(model.cell(3, 15), 'não informado', 'Axial Tolerance');
    assert.equal(model.cell(3, 16), 'não informado', 'Radial Tolerance');
    assert.equal(model.cell(3, 17), 'não informado', 'Coupling GAP Tolerance');
    assert.equal(model.cell(3, 18), '', 'Coluna não mapeada Coupling > Maker/Model deve permanecer vazia');
    assert.equal(model.cell(3, 19), 'Propulsor', 'Equipment Class (Estacionária)');
    assert.equal(model.cell(3, 20), 'ABB', 'Maker (Estacionária)');
    assert.equal(model.cell(3, 21), 'não informado', 'Model (Estacionária)');
    assert.equal(model.cell(3, 22), 'não informado', 'Document');
    assert.match(model.cell(3, 23), /session:/);
    assert.match(model.cell(3, 23), /confirmation:/);
    assert.match(model.cell(3, 23), /group:grupo-atlas@g\.us/);
    assert.match(model.cell(3, 23), /approved_by:5521988887777@s\.whatsapp\.net/);
    assert.match(model.cell(3, 23), /recorded_at:/);
  } finally {
    bot.cleanup();
  }
});

test('QA realista 2: atualização incremental em linha existente preserva valores conhecidos, fórmula não mapeada e comentário humano, preenchendo vazios como "não informado"', async () => {
  const group = 'grupo-atlas@g.us';
  const user = '5521988887777@s.whatsapp.net';

  const existingRow = Array(24).fill('');
  existingRow[0] = 'BRAM Atlas';
  existingRow[1] = 'MCP 1';
  existingRow[3] = 'Caterpillar';
  existingRow[4] = '3516B';
  existingRow[8] = 'Relógio comparador';
  existingRow[18] = '=HYPERLINK("https://exemplo.local/laudo","Laudo")';
  existingRow[20] = 'Leroy-Somer';
  existingRow[23] = 'Nota histórica do cliente';

  const model = createRealisticModelSheet([existingRow]);
  const bot = bootRealisticBot({
    sheetModel: model,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) {
        return geminiJsonResponse({ decision: 'unrelated' });
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'ready',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: {
              method: { value: 'Laser', message: 1, quote: 'Laser' },
              axial_vertical: { value: '+0.03 mm', message: 1, quote: '+0.03 mm' }
            }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });

  try {
    const ts = Math.floor(Date.now() / 1000);
    await bot.handle({
      key: { remoteJid: group, id: 'upd-msg-1', participant: user },
      messageTimestamp: ts,
      message: {
        extendedTextMessage: {
          text: '@bot BRAM Atlas MCP 1 método Laser Axial Vertical +0.03 mm',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    });

    assert.equal(model.rows.length, 3);
    assert.equal(bot.sentMessages.length, 1);
    assert.match(bot.sentMessages[0].text, /Dados atualizados na linha 3/);

    await bot.handle({
      key: { remoteJid: group, id: 'upd-corr-1', participant: user },
      messageTimestamp: ts + 10,
      message: {
        extendedTextMessage: {
          text: 'Executor: Equipe Bordo',
          contextInfo: { stanzaId: bot.sentMessages[0].id }
        }
      }
    });

    assert.equal(bot.sentMessages.length, 2);
    assert.match(bot.sentMessages[1].text, /Dados atualizados na linha 3/);
    assert.doesNotMatch(bot.sentMessages[1].text, /- Executor/);

    assert.equal(model.cell(3, 3), 'Caterpillar', 'Maker Drive preservado');
    assert.equal(model.cell(3, 4), '3516B', 'Model Drive preservado');
    assert.equal(model.cell(3, 7), 'Equipe Bordo', 'Executor atualizado na linha 3');
    assert.equal(model.cell(3, 8), 'Laser', 'Método atualizado');
    assert.equal(model.cell(3, 9), '+0.03 mm', 'Axial Vertical com sinal preservado');
    assert.equal(model.cell(3, 10), 'não informado', 'Vazio em atualização recebe não informado');
    assert.equal(model.cell(3, 18), '=HYPERLINK("https://exemplo.local/laudo","Laudo")', 'Fórmula não mapeada preservada');
    assert.equal(model.cell(3, 20), 'Leroy-Somer', 'Maker Estacionária preservado');
    assert.match(model.cell(3, 23), /^Nota histórica do cliente \| session:/, 'Comentário humano preservado');
  } finally {
    bot.cleanup();
  }
});

test('QA realista 3: imagem com legenda divergente grava demais campos sem gravar valor divergente, cobra resolução e grava escolha na mesma linha', async () => {
  const group = 'grupo-atlas@g.us';
  const user = '5521988887777@s.whatsapp.net';
  const model = createRealisticModelSheet();

  const bot = bootRealisticBot({
    sheetModel: model,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) {
        return geminiJsonResponse({ decision: 'unrelated' });
      }
      if (prompt.includes('Leia o documento inteiro')) {
        return geminiJsonResponse({
          records: [{
            vessel: 'BRAM Atlas',
            equipment: 'MCP 1',
            facts: [{ field: 'Data', value: '22/11/2026', evidence: 'Tela 22/11/2026' }]
          }]
        });
      }
      if (prompt.includes('Leia SOMENTE a imagem anexada')) {
        return geminiJsonResponse({
          compatible: true,
          unit: 'mm',
          values: { 'Axial Vertical': '-0.01' }
        });
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: {
              date: { value: '22/11/2026', message: 1, quote: '22/11/2026' }
            }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });

  try {
    const ts = Math.floor(Date.now() / 1000);
    await bot.handle({
      key: { remoteJid: group, id: 'img-msg-1', participant: user },
      messageTimestamp: ts,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          caption: '@bot BRAM Atlas MCP 1\nAxial Vertical: -0,05 mm',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    });

    assert.equal(model.rows.length, 3);
    assert.equal(model.cell(3, 5), '22/11/2026', 'Data deve ser gravada imediatamente');
    assert.equal(model.cell(3, 9), 'não informado', 'Valor divergente não pode ser gravado');
    assert.equal(bot.sentMessages.length, 1);
    assert.match(bot.sentMessages[0].text, /Divergência em Axial Vertical: legenda -0,05 mm; imagem -0\.01 mm\./);
    assert.match(bot.sentMessages[0].text, /- Axial Vertical/);

    // Usuário informa escolha correta no formato "Campo: valor"
    await bot.handle({
      key: { remoteJid: group, id: 'img-choice', participant: user },
      messageTimestamp: ts + 20,
      message: { extendedTextMessage: { text: 'Axial Vertical: -0,01 mm', contextInfo: { stanzaId: bot.sentMessages[0].id } } }
    });

    assert.equal(model.rows.length, 3);
    assert.equal(model.cell(3, 9), '-0.01 mm', 'Valor escolhido gravado na linha 3');
    assert.equal(bot.sentMessages.length, 2);
    assert.doesNotMatch(bot.sentMessages[1].text, /Divergência em Axial Vertical/);
    assert.doesNotMatch(bot.sentMessages[1].text, /- Axial Vertical/);
  } finally {
    bot.cleanup();
  }
});

test('QA realista 4: falha de leitura do anexo registra pendência, avisa grupo e grava dados da legenda na planilha', async () => {
  const group = 'grupo-atlas@g.us';
  const user = '5521988887777@s.whatsapp.net';
  const model = createRealisticModelSheet();

  const bot = bootRealisticBot({
    sheetModel: model,
    downloadMediaMessageOverride: async () => {
      throw new Error('Falha simulada de download Baileys');
    },
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) {
        return geminiJsonResponse({ decision: 'unrelated' });
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'ready',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: {
              date: { value: '22/11/2026', message: 1, quote: '22/11/2026' },
              axial_vertical: { value: '+0,04 mm', message: 1, quote: 'Axial Vertical: +0,04 mm' }
            }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });

  try {
    const ts = Math.floor(Date.now() / 1000);
    await bot.handle({
      key: { remoteJid: group, id: 'fail-doc-1', participant: user },
      messageTimestamp: ts,
      message: {
        documentMessage: {
          mimetype: 'application/pdf',
          fileName: 'relatorio.pdf',
          caption: '@bot BRAM Atlas MCP 1\nData: 22/11/2026\nAxial Vertical: +0,04 mm',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    });

    assert.equal(bot.sentMessages.length, 2);
    assert.match(bot.sentMessages[0].text, /Não consegui ler o anexo enviado/);
    assert.match(bot.sentMessages[1].text, /A leitura do anexo falhou ou ficou incompleta; os dados da legenda foram gravados\./);

    const pending = bot.readPending();
    assert.ok(pending.some(item => String(item.reason || '').includes('não foi possível ler o anexo')));

    assert.equal(model.rows.length, 3);
    assert.equal(model.cell(3, 0), 'BRAM Atlas');
    assert.equal(model.cell(3, 1), 'MCP 1');
    assert.equal(model.cell(3, 5), '22/11/2026');
    assert.equal(model.cell(3, 9), '+0,04 mm');
  } finally {
    bot.cleanup();
  }
});

test('QA realista 5: múltiplos equipamentos, mensagem duplicada, 2 abertos exigem Responder, retomada após erro 503 e verificação pós-gravação', async () => {
  const group = 'grupo-breeze@g.us';
  const user = '5521988887777@s.whatsapp.net';
  const model = createRealisticModelSheet();
  let inspectCalls = 0;

  const bot = bootRealisticBot({
    sheetModel: model,
    fetchHandler: async (_url, options) => {
      const body = JSON.parse(options.body);
      const prompt = body.contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) {
        return geminiJsonResponse({ decision: 'unrelated' });
      }
      if (body.contents[0].parts.length > 1 && prompt.includes('Leia o documento inteiro')) {
        inspectCalls += 1;
        return geminiJsonResponse({
          records: [
            {
              vessel: 'BRAM Breeze',
              equipment: 'Diesel Generator #1',
              facts: [{ field: 'Coupling GAP', value: '21,10 mm', evidence: 'DG1 Coupling GAP: 21,10 mm' }]
            },
            {
              vessel: 'BRAM Breeze',
              equipment: 'Diesel Generator #2',
              facts: [{ field: 'Coupling GAP', value: '22,20 mm', evidence: 'DG2 Coupling GAP: 22,20 mm' }]
            }
          ]
        });
      }
      if (prompt.includes('período geral') || prompt.includes('distância final do GAP')) {
        return geminiJsonResponse({});
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [
            {
              status: 'incomplete',
              vessel: { value: 'BRAM Breeze', message: 1, quote: 'BRAM Breeze' },
              equipment: { value: 'Diesel Generator #1', message: 1, quote: 'Diesel Generator #1' },
              fields: { coupling_gap: { value: '21,10 mm', message: 1, quote: '21,10 mm' } }
            },
            {
              status: 'incomplete',
              vessel: { value: 'BRAM Breeze', message: 1, quote: 'BRAM Breeze' },
              equipment: { value: 'Diesel Generator #2', message: 1, quote: 'Diesel Generator #2' },
              fields: { coupling_gap: { value: '22,20 mm', message: 1, quote: '22,20 mm' } }
            }
          ]
        });
      }
      return geminiJsonResponse({});
    }
  });

  try {
    const ts = Math.floor(Date.now() / 1000);
    const pdfMsg = {
      key: { remoteJid: group, id: 'dup-pdf-1', participant: user },
      messageTimestamp: ts,
      message: {
        documentMessage: {
          mimetype: 'application/pdf',
          fileName: 'relatorio-dgs.pdf',
          caption: '@bot relatório dos DGs da BRAM Breeze',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    };

    await bot.handle(pdfMsg);
    // Entrega repetida do mesmo messageId não deve reprocessar nem chamar inspectAttachment novamente
    await bot.handle(pdfMsg);
    assert.equal(inspectCalls, 1);

    assert.equal(model.rows.length, 4);
    assert.equal(model.cell(3, 1), 'Diesel Generator #1');
    assert.equal(model.cell(3, 13), '21,10 mm');
    assert.equal(model.cell(4, 1), 'Diesel Generator #2');
    assert.equal(model.cell(4, 13), '22,20 mm');
    assert.equal(bot.sentMessages.length, 2);

    const dg1Prop = bot.sentMessages.find(m => m.text.includes('Diesel Generator #1'));
    assert.ok(dg1Prop);

    // Sem citar quando há 2 alinhamentos em aberto: bot orienta usar "Responder"
    await bot.handle({
      key: { remoteJid: group, id: 'ambig-no-quote', participant: user },
      messageTimestamp: ts + 5,
      message: { conversation: 'Executor: Navship' }
    });
    assert.match(bot.sentMessages[2].text, /Há mais de um alinhamento em aberto\. Use “Responder”/);
    assert.equal(model.cell(3, 7), 'não informado');
    assert.equal(model.cell(4, 7), 'não informado');

    // Simula erro transitório 503 do Sheets no batchUpdate ao responder DG #1
    model.state.failNextBatchUpdate = Object.assign(new Error('Service Unavailable'), { code: 503 });
    await bot.handle({
      key: { remoteJid: group, id: 'dg1-upd-fail', participant: user },
      messageTimestamp: ts + 10,
      message: { extendedTextMessage: { text: 'Executor: Navship', contextInfo: { stanzaId: dg1Prop.id } } }
    });
    assert.match(bot.sentMessages[3].text, /Não consegui concluir a gravação no Google Sheets/);
    assert.equal(model.cell(3, 7), 'não informado');

    // Retomada com novo messageId grava Executor na linha 3
    await bot.handle({
      key: { remoteJid: group, id: 'dg1-upd-retry', participant: user },
      messageTimestamp: ts + 20,
      message: { extendedTextMessage: { text: 'Executor: Navship', contextInfo: { stanzaId: dg1Prop.id } } }
    });
    assert.equal(model.cell(3, 7), 'Navship');
    assert.match(bot.sentMessages[4].text, /Dados atualizados na linha 3/);

    // Verificação pós-gravação detecta divergência caso a planilha retorne dado diferente do escrito
    model.state.corruptNextAppend = true;
    const rev = crypto.createHash('sha256')
      .update(JSON.stringify(['Modelo alinhamento', 'bram breeze', 'dg3', REALISTIC_GROUPS, REALISTIC_HEADERS, undefined, {}]))
      .digest('hex');
    await assert.rejects(
      () => recordHistory(model.sheets, 'records-id', {
        vessel: 'BRAM Breeze',
        equipment: 'Diesel Generator #3',
        axial_vertical: '0.01 mm'
      }, 'sess-dg3', { target: { row: null, revision: rev, current: {}, tabTitle:'Modelo alinhamento' }, confirmationId: 'conf-dg3' }),
      /Gravação não verificada na planilha/
    );
  } finally {
    bot.cleanup();
  }
});

test('QA realista 6: restrição opcional de remetente e diagnóstico claro para aspas ou unidade ausente sem loop', async () => {
  const group = 'grupo-atlas@g.us';
  const requester = '5521911112222@s.whatsapp.net';
  const isabela = '5521988887777@s.whatsapp.net';

  // (a) Quando RESTRICT_CONFIRMATION_TO_REQUESTER=true, outro participante é bloqueado
  const modelA = createRealisticModelSheet();
  const botA = bootRealisticBot({
    env: { RESTRICT_CONFIRMATION_TO_REQUESTER: 'true' },
    sheetModel: modelA,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) return geminiJsonResponse({ decision: 'unrelated' });
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: { axial_vertical: { value: '-0.02 mm', message: 1, quote: '-0.02 mm' } }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });
  try {
    const ts = Math.floor(Date.now() / 1000);
    await botA.handle({
      key: { remoteJid: group, id: 'a-1', participant: requester },
      messageTimestamp: ts,
      message: { extendedTextMessage: { text: '@bot BRAM Atlas MCP 1 Axial Vertical: -0.02 mm', contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] } } }
    });
    const propA = botA.sentMessages[0];

    await botA.handle({
      key: { remoteJid: group, id: 'a-2', participant: isabela },
      messageTimestamp: ts + 5,
      message: { extendedTextMessage: { text: 'Axial Vertical: -0,01 mm', contextInfo: { stanzaId: propA.id } } }
    });
    assert.match(botA.sentMessages[1].text, /Somente a pessoa que solicitou/);
    assert.equal(modelA.cell(3, 9), '-0.02 mm', 'Valor não pode ser alterado por não autorizado');
  } finally {
    botA.cleanup();
  }

  // (b) Com permissão normal: campo com aspas e medição sem unidade geram avisos específicos sem corromper células
  const modelB = createRealisticModelSheet();
  const botB = bootRealisticBot({
    sheetModel: modelB,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('classifica mensagens')) return geminiJsonResponse({ decision: 'unrelated' });
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'BRAM Atlas', message: 1, quote: 'BRAM Atlas' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: { axial_vertical: { value: '-0.02 mm', message: 1, quote: '-0.02 mm' } }
          }]
        });
      }
      return geminiJsonResponse({});
    }
  });
  try {
    const ts = Math.floor(Date.now() / 1000);
    await botB.handle({
      key: { remoteJid: group, id: 'b-1', participant: requester },
      messageTimestamp: ts,
      message: { extendedTextMessage: { text: '@bot BRAM Atlas MCP 1 Axial Vertical: -0.02 mm', contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] } } }
    });
    const propB = botB.sentMessages[0];

    await botB.handle({
      key: { remoteJid: group, id: 'b-2', participant: isabela },
      messageTimestamp: ts + 5,
      message: { extendedTextMessage: { text: '“Maker: WEG”', contextInfo: { stanzaId: propB.id } } }
    });
    await botB.handle({
      key: { remoteJid: group, id: 'b-3', participant: isabela },
      messageTimestamp: ts + 10,
      message: { extendedTextMessage: { text: 'Radial Vertical: 0,05', contextInfo: { stanzaId: propB.id } } }
    });
    await botB.handle({
      key: { remoteJid: group, id: 'b-4', participant: isabela },
      messageTimestamp: ts + 15,
      message: { extendedTextMessage: { text: 'Radial Horizontal: abc', contextInfo: { stanzaId: botB.sentMessages.at(-1).id } } }
    });

    assert.match(botB.sentMessages[1].text, /Campo não reconhecido: “Maker/);
    assert.equal(modelB.cell(3, 3), 'não informado');
    assert.equal(modelB.cell(3, 11), '0.05 mm');
    assert.match(botB.sentMessages.at(-1).text, /Informe um valor válido e a unidade para: Radial Horizontal/);
    assert.equal(modelB.cell(3, 12), 'não informado');
  } finally {
    botB.cleanup();
  }
});

test('QA realista 7: typo Deborah Key pede confirmação DEBORAH KAY, lê foto PRUFTECHNIK, enriquece via Taxonomia/Glossário e grava na aba MCP - SHAFT sem Equipment / Tag', async () => {
  const rows = [
    ['Drive Machine', '', '', '', 'Historico de alinhamento', '', '', '', '', '', '', '', '', 'Coupling', 'Maquina Estacionária', '', '', 'Reference'],
    ['Vessel', 'Equipment Class', 'Maker', 'Model', 'Data', 'Motivação', 'Executor', 'Método', 'Axial Vertical', 'Axial Horizontal', 'Radial Vertical', 'Radial Horizontal', 'Coupling GAP', 'Maker/Model', 'Equipment Class', 'Maker', 'Model', 'Document', 'Comments', 'Grupo - Whatsapp'],
    ['DEBORAH KAY', 'Propulsion Engine No.1', 'CATERPILLAR INC.', '3608', '16/11/2023', 'docagem', 'Navship', 'laser', '-0.02 mm', '-0.02 mm', '-0.02 mm', '-0.45 mm', '120 mm', '', '', '', '', '', '', 'Sr Alinhamento - Comissionamento'],
    ['DEBORAH KAY', 'Propulsion Engine No.2', 'CATERPILLAR INC.', '3608', '03/09/2017', 'docagem', 'Navship', 'laser', '0.05 mm', '-0.07 mm', '-0.02 mm', '0.145 mm', '120 mm', '', '', '', '', '', '', 'Sr Alinhamento - Comissionamento']
  ];
  const colToIndex = col => [...col].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const configTabs = {
    Taxonomia: [
      ['Vessel', 'Equipment Class', 'Maker', 'Model'],
      ['DEBORAH KAY', 'Propulsion Engine No.1', 'CATERPILLAR INC.', '3608'],
      ['DEBORAH KAY', 'Propulsion Engine No.2', 'CATERPILLAR INC.', '3608']
    ],
    Glossario: [
      ['Taxonomia', 'Possiveis nomes', 'bordo'],
      ['Propulsion Engine No.1', 'MCP; motor de propulsão', 'bombordo; portside'],
      ['Propulsion Engine No.2', 'MCP; motor de propulsão', 'boreste; starboard']
    ],
    'Configurações': [['Maquina a ser alinhada / Drive Machine', 'Maquina estacionária'], ['MCP', 'Linha de eixo']],
    Masterlist: [['Nome', 'Operação'], ['DEBORAH KAY', 'AHTS']]
  };
  const sheets = {
    spreadsheets: {
      get: async ({ spreadsheetId }) => ({
        data: {
          sheets: spreadsheetId === 'config-id'
            ? Object.keys(configTabs).map(title => ({ properties: { title } }))
            : [{ properties: { title: 'MCP - SHAFT' } }, { properties: { title: 'GEARBOX - SHAFT GEN' } }]
        }
      }),
      values: {
        get: async ({ spreadsheetId, range }) => {
          if (spreadsheetId === 'config-id') {
            const tab = range.match(/^'([^']+)'!/)?.[1];
            return { data: { values: configTabs[tab] || [] } };
          }
          return { data: { values: range.endsWith('ZZ2') ? rows.slice(0, 2) : rows.map(r => [...r]) } };
        },
        append: async ({ requestBody }) => {
          rows.push([...requestBody.values[0]]);
          return { data: { updates: { updatedRange: `'MCP - SHAFT'!A${rows.length}:T${rows.length}` } } };
        },
        batchUpdate: async ({ requestBody }) => {
          for (const item of requestBody.data) {
            const m = item.range.match(/!([A-Z]+)(\d+)$/);
            const r = Number(m[2]) - 1, c = colToIndex(m[1]);
            while (rows[r].length <= c) rows[r].push('');
            rows[r][c] = item.values[0][0];
          }
          return { data: {} };
        }
      }
    }
  };
  const model = { sheets, rows, state: { writes: [] }, cell: (r, c) => rows[r - 1]?.[c] };
  const bot = bootRealisticBot({
    sheetModel: model,
    autoSelect: false,
    downloadMediaMessageOverride: async () => Buffer.from('fake-pruftechnik-jpg'),
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('Leia SOMENTE a imagem anexada')) {
        return geminiJsonResponse({
          compatible: true,
          unit: 'mm',
          values: { 'Axial Vertical': '0.03', 'Radial Vertical': '-0.07', 'Axial Horizontal': '0.00', 'Radial Horizontal': '-0.02' }
        });
      }
      if (prompt.includes('Leia o documento inteiro')) {
        return geminiJsonResponse({
          records: [{
            vessel: 'Deborah Key',
            equipment: 'MCP 01',
            facts: [
              { field: 'Data', value: '22/11/2026', evidence: 'data: 22/11/2026' },
              { field: 'Método', value: 'laser', evidence: 'Metodo: laser' },
              { field: 'Executor', value: 'navship', evidence: 'executor: navship' },
              { field: 'Motivação', value: 'falha no acoplamento', evidence: 'motivação: falha no acoplamento' }
            ]
          }]
        });
      }
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'Deborah Key', message: 1, quote: 'Deborah Key' },
            suggested_vessel: 'DEBORAH KAY',
            equipment: { value: 'MCP 01', message: 1, quote: 'MCP 01' },
            fields: {
              date: { value: '22/11/2026', message: 1, quote: 'data: 22/11/2026' },
              method: { value: 'laser', message: 1, quote: 'Metodo: laser' },
              executor: { value: 'navship', message: 1, quote: 'executor: navship' },
              motivation: { value: 'falha no acoplamento', message: 1, quote: 'motivação: falha no acoplamento' }
            }
          }]
        });
      }
      return geminiJsonResponse({ decision: 'related' });
    }
  });
  bot.sock.groupMetadata = async () => ({ subject: 'Sr Alinhamento - Comissionamento' });
  const group = 'deborah@g.us';
  const participant = '5521977778888@s.whatsapp.net';
  const ts = Math.floor(Date.now() / 1000);
  try {
    await bot.handle({
      key: { remoteJid: group, id: 'd-1', participant },
      messageTimestamp: ts,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          caption: '@bot favor notar dados de alinhamento do MCP 01 do Deborah Key\ndata: 22/11/2026\nMetodo: laser\nexecutor: navship\nmotivação: falha no acoplamento',
          contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] }
        }
      }
    });
    // 1. Antes de gravar ou escolher aba, pergunta se quis dizer DEBORAH KAY
    assert.equal(rows.length, 4);
    assert.match(bot.sentMessages.at(-1).text, /Não encontrei "Deborah Key".*Você quis dizer \*DEBORAH KAY\*/s);

    // 2. Usuário responde "sim" sem citação -> bot segue para escolha da aba
    await bot.handle({
      key: { remoteJid: group, id: 'd-2', participant },
      messageTimestamp: ts + 5,
      message: { conversation: 'sim' }
    });
    assert.equal(rows.length, 4);
    assert.ok(bot.sentMessages.some(m => /Escolha a aba para DEBORAH KAY/.test(m.text || '')));

    // 3. Usuário responde "1" sem citação -> grava nova linha 5 com Taxonomia + 4 medições da foto
    await bot.handle({
      key: { remoteJid: group, id: 'd-3', participant },
      messageTimestamp: ts + 10,
      message: { conversation: '1' }
    });
    assert.equal(rows.length, 5);
    assert.equal(rows[4][0], 'DEBORAH KAY');
    assert.equal(rows[4][1], 'Propulsion Engine No.1');
    assert.equal(rows[4][2], 'CATERPILLAR INC.');
    assert.equal(rows[4][3], '3608');
    assert.equal(rows[4][4], '22/11/2026');
    assert.equal(rows[4][5], 'falha no acoplamento');
    assert.equal(rows[4][6], 'navship');
    assert.equal(rows[4][7], 'laser');
    assert.equal(rows[4][8], '0.03 mm');
    assert.equal(rows[4][9], '0.00 mm');
    assert.equal(rows[4][10], '-0.07 mm');
    assert.equal(rows[4][11], '-0.02 mm');
    assert.equal(rows[4][19], 'Sr Alinhamento - Comissionamento');
    assert.match(bot.sentMessages.at(-1).text, /Dados recebidos gravados na nova linha 5 da aba "MCP - SHAFT"/);
    assert.match(bot.sentMessages.at(-1).text, /Coupling GAP/);
    assert.doesNotMatch(bot.sentMessages.at(-1).text, /Axial Vertical/);

    // 4. Usuário completa Coupling gap sem unidade "mm" e sem citação -> atualiza mesma linha 5 e encerra
    await bot.handle({
      key: { remoteJid: group, id: 'd-4', participant },
      messageTimestamp: ts + 15,
      message: { conversation: 'Coupling gap: 0.45' }
    });
    assert.equal(rows.length, 5);
    assert.equal(rows[4][12], '0.45 mm');
    assert.match(bot.sentMessages.at(-1).text, /Dados atualizados na linha 5 da aba "MCP - SHAFT"/);
    assert.match(bot.sentMessages.at(-1).text, /Todos os campos obrigatórios foram preenchidos!/);
    // Linhas históricas 3 e 4 intactas
    assert.equal(rows[2][4], '16/11/2023');
    assert.equal(rows[3][4], '03/09/2017');
  } finally {
    bot.cleanup();
  }
});

test('QA realista 8: mensagem de duas linhas às 21h35 preserva Vessel + Reduction Gear No.2, pede só equipamento quando houver dúvida e explica quando não há linha correspondente', async () => {
  const group = 'pride-2135@g.us';
  const participant = '5521988887777@s.whatsapp.net';
  const ts = Math.floor(Date.now() / 1000);

  // (a) Linha 2 inequívoca ("Vessel: Navegantes Pride\nReduction Gear No.2") preserva ambos e grava
  const modelA = createRealisticModelSheet();
  const botA = bootRealisticBot({
    sheetModel: modelA,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{ status: 'incomplete', vessel: null, equipment: null, fields: { date: { value: '22/11/2026', message: 1, quote: '22/11/2026' } } }]
        });
      }
      return geminiJsonResponse({ decision: 'related' });
    }
  });
  try {
    await botA.handle({
      key: { remoteJid: group, id: 'p-1', participant },
      messageTimestamp: ts,
      message: { extendedTextMessage: { text: '@bot alinhamento 22/11/2026', contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] } } }
    });
    assert.equal(modelA.rows.length, 2);
    assert.match(botA.sentMessages.at(-1).text, /Informe a embarcação e o equipamento/);

    await botA.handle({
      key: { remoteJid: group, id: 'p-2', participant },
      messageTimestamp: ts + 5,
      message: { conversation: 'Vessel: Navegantes Pride\nReduction Gear No.2' }
    });
    assert.equal(modelA.rows.length, 3);
    assert.equal(modelA.cell(3, 0), 'Navegantes Pride');
    assert.equal(modelA.cell(3, 1), 'Reduction Gear No.2');
    assert.match(botA.sentMessages.at(-1).text, /Dados recebidos gravados na nova linha 3/);
  } finally {
    botA.cleanup();
  }

  // (b) Linha 2 duvidosa ("Vessel: Navegantes Pride\nSetor Sul") preserva embarcação e pede confirmação SÓ do equipamento
  const modelB = createRealisticModelSheet();
  const botB = bootRealisticBot({
    sheetModel: modelB,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({ records: [{ status: 'incomplete', vessel: null, equipment: null, fields: {} }] });
      }
      return geminiJsonResponse({ decision: 'related' });
    }
  });
  try {
    await botB.handle({
      key: { remoteJid: group, id: 'q-1', participant },
      messageTimestamp: ts,
      message: { extendedTextMessage: { text: '@bot alinhamento finalizado', contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] } } }
    });
    await botB.handle({
      key: { remoteJid: group, id: 'q-2', participant },
      messageTimestamp: ts + 5,
      message: { conversation: 'Vessel: Navegantes Pride\nSetor Sul' }
    });
    assert.equal(modelB.rows.length, 2);
    assert.match(botB.sentMessages.at(-1).text, /Identifiquei a embarcação \(Navegantes Pride\), mas fiquei em dúvida sobre o equipamento \(“Setor Sul”\)/);
    assert.doesNotMatch(botB.sentMessages.at(-1).text, /Informe a embarcação e o equipamento/);
  } finally {
    botB.cleanup();
  }

  // (c) Ambos reconhecidos, mas a planilha exige linha existente e não possui linha para Reduction Gear No.2
  const modelC = createRealisticModelSheet([['Navegantes Pride', 'MCP 1', 'Propulsion Engine', 'CAT', '3606', '10/01/2026']]);
  const botC = bootRealisticBot({
    sheetModel: modelC,
    fetchHandler: async (_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      if (prompt.includes('Extraia um registro')) {
        return geminiJsonResponse({
          records: [{
            status: 'incomplete',
            vessel: { value: 'Navegantes Pride', message: 1, quote: 'Navegantes Pride' },
            equipment: { value: 'MCP 1', message: 1, quote: 'MCP 1' },
            fields: { date: { value: '10/01/2026', message: 1, quote: '10/01/2026' } }
          }]
        });
      }
      return geminiJsonResponse({ decision: 'related' });
    }
  });
  try {
    await botC.handle({
      key: { remoteJid: group, id: 'r-1', participant },
      messageTimestamp: ts,
      message: { extendedTextMessage: { text: '@bot Navegantes Pride MCP 1 10/01/2026', contextInfo: { mentionedJid: ['5511999990000@s.whatsapp.net'] } } }
    });
    assert.equal(modelC.rows.length, 3);
    // Simula remoção da linha na planilha antes da complementação com os dois campos
    modelC.rows.splice(2, 1);
    await botC.handle({
      key: { remoteJid: group, id: 'r-2', participant },
      messageTimestamp: ts + 5,
      message: { conversation: 'Vessel: Navegantes Pride\nMCP 1' }
    });
    assert.equal(modelC.rows.length, 2);
    assert.match(botC.sentMessages.at(-1).text, /Identifiquei Navegantes Pride e MCP 1, mas não localizei uma linha correspondente na aba "Modelo alinhamento"/);
  } finally {
    botC.cleanup();
  }
});
