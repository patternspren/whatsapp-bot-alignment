const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rowsAsObjects, enrichFromConfig, findVesselCandidate } = require('../alignment_config');

test('finds the masterlist header after its merged title row', () => {
  const rows = [['', 'Navio'], ['Nome', 'Operação', 'Design', 'ID'], ['Vessel A', 'PSV', 'Model X', '123']];
  assert.deepEqual(rowsAsObjects(rows, ['nome', 'vessel', 'navio']), [
    { nome: 'Vessel A', operacao: 'PSV', design: 'Model X', id: '123' }
  ]);
});

test('enriquece Equipment Class, Maker e Model via Taxonomia e Glossario com bordo', () => {
  const config = {
    taxonomy: [
      { vessel: 'JOE GRIFFIN', 'equipment class': 'Propulsion Engine No.1', maker: 'CATERPILLAR INC.', model: 'C280_8' },
      { vessel: 'JOE GRIFFIN', 'equipment class': 'Propulsion Engine No.2', maker: 'CATERPILLAR INC.', model: 'C280_8' },
      { vessel: 'JOE GRIFFIN', 'equipment class': 'Shaft Generator No.1, Alternator', maker: 'KATO ENGINEERING, INC.', model: 'AA27953000' }
    ],
    glossary: [
      { taxonomia: 'Propulsion Engine No.1', 'possiveis nomes': 'MCP; Motor; motor de propulsão', bordo: 'bombordo; portside, vante; forward' },
      { taxonomia: 'Propulsion Engine No.2', 'possiveis nomes': 'MCP; Motor; motor de propulsão', bordo: 'boreste, starboard, ré, aft' }
    ]
  };
  const enriched = enrichFromConfig({ vessel: 'Joe Griffin', equipment: 'MCP Bombordo' }, config);
  assert.equal(enriched.class, 'Propulsion Engine No.1');
  assert.equal(enriched.maker, 'CATERPILLAR INC.');
  assert.equal(enriched.model, 'C280_8');

  const withoutSide = enrichFromConfig({ vessel: 'Joe Griffin', equipment: 'MCP' }, config);
  assert.equal(withoutSide.class, undefined);
  assert.equal(withoutSide.maker, 'CATERPILLAR INC.');
  assert.equal(withoutSide.model, 'C280_8');

  const explicitPreserved = enrichFromConfig({ vessel: 'Joe Griffin', equipment: 'MCP Bombordo', maker: 'CAT', model: '3512C' }, config);
  assert.equal(explicitPreserved.class, 'Propulsion Engine No.1');
  assert.equal(explicitPreserved.maker, 'CAT');
  assert.equal(explicitPreserved.model, '3512C');
});

test('findVesselCandidate sugere embarcação da Masterlist/Taxonomia com typo ou sugestão validada do Gemini e rejeita alucinação', () => {
  const config = {
    masterlist: [
      { nome: 'DEBORAH KAY' },
      { nome: 'JOE GRIFFIN' },
      { nome: 'NAVEGANTES PRIDE' },
      { nome: 'SANTOS SAILOR' },
      { nome: 'SANTOS SCOUT' }
    ],
    taxonomy: [
      { vessel: 'DEBORAH KAY', 'equipment class': 'Propulsion Engine No.1', maker: 'CATERPILLAR INC.', model: '3608' }
    ],
    glossary: [
      { taxonomia: 'Propulsion Engine No.1', 'possiveis nomes': 'MCP; motor de propulsão', bordo: 'bombordo; portside' },
      { taxonomia: 'Propulsion Engine No.2', 'possiveis nomes': 'MCP; motor de propulsão', bordo: 'boreste; starboard' }
    ]
  };
  assert.deepEqual(findVesselCandidate('Joe Griffin', config), { status: 'exact', canonical: 'JOE GRIFFIN' });
  assert.deepEqual(findVesselCandidate('Deborah Key', config), { status: 'suggested', canonical: 'DEBORAH KAY', source: 'fuzzy' });
  assert.deepEqual(findVesselCandidate('DK', config, 'DEBORAH KAY'), { status: 'suggested', canonical: 'DEBORAH KAY', source: 'gemini' });
  assert.deepEqual(findVesselCandidate('Navio Desconhecido', config, 'Navio Inventado'), { status: 'unknown' });
  assert.deepEqual(findVesselCandidate('Pride', config), { status: 'suggested', canonical: 'NAVEGANTES PRIDE', source: 'token' });
  assert.deepEqual(findVesselCandidate('Santos', config), { status: 'unknown' });

  // Glossário funciona de forma independente com número explícito, mas não presume que bombordo equivale a No.1/No.2 sem Taxonomia do navio
  const fallback = enrichFromConfig({ vessel: 'Navio Novo', equipment: 'MCP 01' }, config);
  assert.equal(fallback.class, 'Propulsion Engine No.1');
  assert.equal(fallback.maker, undefined);
  const noSidePresumption = enrichFromConfig({ vessel: 'NAVEGANTES PRIDE', equipment: 'Caixa redutora de bombordo' }, {
    ...config,
    glossary: [
      ...config.glossary,
      { taxonomia: 'Reduction Gear No.1', 'possiveis nomes': 'caixa redutora; gearbox', bordo: 'bombordo; portside' },
      { taxonomia: 'Reduction Gear No.2', 'possiveis nomes': 'caixa redutora; gearbox', bordo: 'boreste; starboard' }
    ]
  });
  assert.equal(noSidePresumption.class, undefined);
});

