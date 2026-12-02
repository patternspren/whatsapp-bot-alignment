const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rowsAsObjects, enrichFromConfig } = require('../alignment_config');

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

