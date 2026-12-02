const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();

function findHeaderRow(rows, aliases) {
  const allowed = new Set(aliases.map(norm));
  let bestIndex = -1;
  let bestScore = 0;
  let bestNonEmpty = 0;
  const limit = Math.min(rows.length, 15);
  for (let i = 0; i < limit; i++) {
    const row = rows[i] || [];
    const score = row.filter(cell => allowed.has(norm(cell))).length;
    const nonEmpty = row.filter(cell => String(cell || '').trim()).length;
    if (score > bestScore || (score === bestScore && score > 0 && nonEmpty > bestNonEmpty)) {
      bestScore = score;
      bestNonEmpty = nonEmpty;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function rowsAsObjects(rows, headerAliases) {
  const headerIndex = findHeaderRow(rows, headerAliases);
  if (headerIndex < 0) return [];
  const headers = rows[headerIndex].map(norm);
  return rows.slice(headerIndex + 1).filter(row => row.some(cell => String(cell || '').trim()))
    .map(row => Object.fromEntries(headers.map((header, i) => [header, String(row[i] || '').trim()]).filter(([, v]) => v)));
}

async function loadAlignmentConfig(sheets, spreadsheetId) {
  if (!spreadsheetId) throw new Error('CONFIG_SPREADSHEET_ID ausente');
  const { data: metadata } = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' });
  const titleMap = new Map((metadata.sheets || []).map(s => [norm(s.properties.title), s.properties.title]));
  const findTab = (...names) => names.map(norm).map(n => titleMap.get(n)).find(Boolean);
  const tabs = {
    taxonomy: findTab('Taxonomia'),
    glossary: findTab('Glossario', 'Glossário'),
    combinations: findTab('Configurações', 'Maquina a ser alinhada / Drive Machine'),
    masterlist: findTab('masterlist', 'Navio')
  };
  const missing = Object.entries(tabs).filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) throw new Error('Abas de configuração ausentes: ' + missing.join(', '));
  const read = async name => {
    const { data } = await sheets.spreadsheets.values.get({ spreadsheetId, range: `'${name.replace(/'/g, "''")}'!A1:ZZ5000` });
    return data.values || [];
  };
  const [taxonomyRows, glossaryRows, combinationRows, masterRows] = await Promise.all(Object.values(tabs).map(read));
  const taxonomy = rowsAsObjects(taxonomyRows, ['taxonomia', 'equipment class', 'classe do equipamento']);
  const glossary = rowsAsObjects(glossaryRows, ['taxonomia', 'glossario', 'glossary', 'possiveis nomes', 'nomes possíveis', 'termo', 'term', 'nome alternativo', 'bordo']);
  const combinations = rowsAsObjects(combinationRows, ['maquina a ser alinhada / drive machine', 'drive machine', 'maquina a ser alinhada']);
  const masterlist = rowsAsObjects(masterRows, ['nome', 'vessel', 'embarcacao', 'navio']);
  if (!taxonomy.length || !glossary.length || !masterlist.length) throw new Error('Uma ou mais abas de configuração não contêm cabeçalhos/dados reconhecíveis');
  return { taxonomy, glossary, combinations, masterlist };
}

const GENERIC_ALIAS_TERMS = new Set([
  'motor', 'drive', 'alternador', 'alternator', 'bomba', 'pump', 'engine',
  'eletrico', 'eletrica', 'electric', 'maquina', 'machine', 'equipamento', 'equipment'
]);

const isKnownValue = value => !['', 'nao informado', 'desconhecido'].includes(norm(value));

function splitAliasTerms(value) {
  return String(value || '')
    .split(/[;,/]+/)
    .map(norm)
    .filter(term => term.length >= 2 && !GENERIC_ALIAS_TERMS.has(term));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(textNorm, term) {
  if (!textNorm || !term) return false;
  if (textNorm === term) return true;
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`).test(textNorm);
}

function detectSide(textNorm) {
  if (/\b(?:bombordo|portside|port|bb|vante|forward|fwd)\b/.test(textNorm)) return 'port';
  if (/\b(?:boreste|starboard|stbd|be|re|aft)\b/.test(textNorm)) return 'starboard';
  return '';
}

function detectNumber(textNorm) {
  const glued = textNorm.match(/\b(?:mcp|dg|mca|btt|stt|sdt|sg|gen)\s*(?:no\.?\s*|#\s*)?0*(\d+)\b/);
  if (glued) return glued[1];
  const explicit = textNorm.match(/\b(?:no\.?\s*|#\s*)0*(\d+)\b/);
  if (explicit) return explicit[1];
  const trailing = textNorm.match(/\s0*(\d+)\b/);
  return trailing ? trailing[1] : '';
}

function glossaryTerms(row) {
  const raw = row['possiveis nomes'] || row['nomes possiveis'] || row.glossario || row.glossary || row.termo || row.term || row['nome alternativo'] || '';
  return splitAliasTerms(raw);
}

function enrichFromConfig(data, config) {
  if (!data || !config?.taxonomy?.length || !isKnownValue(data.vessel)) return { ...data };
  const rawEq = isKnownValue(data.equipment) ? data.equipment : (isKnownValue(data.class) ? data.class : '');
  if (!isKnownValue(rawEq)) return { ...data };

  const vesselNorm = norm(data.vessel);
  let vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === vesselNorm);
  if (!vesselRows.length) {
    const distinctVessels = [...new Set(config.taxonomy.map(row => norm(row.vessel || row.navio || row.embarcacao || row.nome)).filter(Boolean))];
    const fuzzy = distinctVessels.filter(v => v.endsWith(' ' + vesselNorm) || vesselNorm.endsWith(' ' + v));
    if (fuzzy.length === 1) {
      vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === fuzzy[0]);
    }
  }
  if (!vesselRows.length) return { ...data };

  const glossaryByTax = new Map();
  for (const row of config.glossary || []) {
    const key = norm(row.taxonomia || row['equipment class'] || row['classe do equipamento']);
    if (!key) continue;
    const prev = glossaryByTax.get(key) || { terms: [], bordo: '' };
    prev.terms.push(...glossaryTerms(row));
    if (row.bordo) prev.bordo = [prev.bordo, row.bordo].filter(Boolean).join('; ');
    glossaryByTax.set(key, prev);
  }

  const eqNorm = norm(rawEq);
  const eqNum = detectNumber(eqNorm);
  const eqSide = detectSide(eqNorm);
  const eqBaseNoNum = eqNorm.replace(/\b(?:no\.?\s*|#\s*)?0*\d+\b/g, ' ').replace(/\b(?:bombordo|portside|port|bb|boreste|starboard|stbd|be|vante|forward|fwd|re|aft)\b/g, ' ').replace(/\s+/g, ' ').trim();

  let candidates = vesselRows.filter(row => {
    const taxName = row['equipment class'] || row.taxonomia || row['classe do equipamento'] || '';
    const taxNorm = norm(taxName);
    if (!taxNorm) return false;
    if (eqNorm === taxNorm) return true;
    const taxBase = taxNorm.replace(/\bno\.?\s*\d+\b/g, '').replace(/,\s*(?:alternator|elect\.?\s*motor)\b/g, '').replace(/\s+/g, ' ').trim();
    if (eqBaseNoNum && taxBase && (containsTerm(eqBaseNoNum, taxBase) || containsTerm(taxBase, eqBaseNoNum))) return true;
    const entry = glossaryByTax.get(taxNorm);
    if (entry?.terms?.some(term => containsTerm(eqNorm, term) || (eqBaseNoNum && containsTerm(eqBaseNoNum, term)))) return true;
    return false;
  });

  if (!candidates.length) return { ...data };

  if (eqNum) {
    const byNum = candidates.filter(row => {
      const taxNorm = norm(row['equipment class'] || row.taxonomia || row['classe do equipamento']);
      return new RegExp(`\\b(?:no\\.?\\s*|#\\s*)0*${eqNum}\\b`).test(taxNorm);
    });
    if (byNum.length) candidates = byNum;
  } else if (eqSide) {
    const bySide = candidates.filter(row => {
      const taxNorm = norm(row['equipment class'] || row.taxonomia || row['classe do equipamento']);
      const bordoNorm = norm(glossaryByTax.get(taxNorm)?.bordo || '');
      return detectSide(bordoNorm) === eqSide;
    });
    if (bySide.length) candidates = bySide;
  }

  const result = { ...data };
  const uniqueField = (getter) => {
    const vals = candidates.map(getter).filter(isKnownValue);
    if (vals.length !== candidates.length) return '';
    const distinct = [...new Set(vals.map(norm))];
    return distinct.length === 1 ? vals[0] : '';
  };

  const resolvedClass = candidates.length === 1
    ? (candidates[0]['equipment class'] || candidates[0].taxonomia || candidates[0]['classe do equipamento'] || '')
    : uniqueField(r => r['equipment class'] || r.taxonomia || r['classe do equipamento']);
  const resolvedMaker = uniqueField(r => r.maker || r.fabricante);
  const resolvedModel = uniqueField(r => r.model || r.modelo);

  if (!isKnownValue(result.class) && isKnownValue(resolvedClass)) result.class = resolvedClass;
  if (!isKnownValue(result.maker) && isKnownValue(resolvedMaker)) result.maker = resolvedMaker;
  if (!isKnownValue(result.model) && isKnownValue(resolvedModel)) result.model = resolvedModel;
  return result;
}

module.exports = { norm, rowsAsObjects, loadAlignmentConfig, enrichFromConfig };

