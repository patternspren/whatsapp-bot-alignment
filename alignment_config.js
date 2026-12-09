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

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

const VESSEL_PREFIX_RE = /^(?:bram|psv|ahts|osrv|rsv|lh|mv|m\/v)\s+/;

function knownVessels(config) {
  const byNorm = new Map();
  for (const row of config?.masterlist || []) {
    const raw = String(row.nome || row.vessel || row.embarcacao || row.navio || '').trim();
    const key = norm(raw);
    if (key && !byNorm.has(key)) byNorm.set(key, raw);
  }
  for (const row of config?.taxonomy || []) {
    const raw = String(row.vessel || row.navio || row.embarcacao || row.nome || '').trim();
    const key = norm(raw);
    if (key && !byNorm.has(key)) byNorm.set(key, raw);
  }
  return byNorm;
}

function findVesselCandidate(rawVessel, config, geminiSuggestion = '') {
  if (!isKnownValue(rawVessel)) return { status: 'missing' };
  const vessels = knownVessels(config);
  if (!vessels.size) return { status: 'unknown' };

  const inputNorm = norm(rawVessel);
  const inputCore = inputNorm.replace(VESSEL_PREFIX_RE, '').trim();
  if (vessels.has(inputNorm)) return { status: 'exact', canonical: vessels.get(inputNorm) };

  const exactCore = [...vessels.entries()].filter(([k]) => k === inputCore || k.replace(VESSEL_PREFIX_RE, '').trim() === inputCore);
  if (exactCore.length === 1) return { status: 'exact', canonical: exactCore[0][1] };

  if (isKnownValue(geminiSuggestion)) {
    const sugNorm = norm(geminiSuggestion);
    const sugCore = sugNorm.replace(VESSEL_PREFIX_RE, '').trim();
    const matched = vessels.get(sugNorm) || [...vessels.entries()].find(([k]) => k.replace(VESSEL_PREFIX_RE, '').trim() === sugCore)?.[1];
    if (matched && norm(matched) !== inputNorm) {
      return { status: 'suggested', canonical: matched, source: 'gemini' };
    }
  }

  const maxDist = inputCore.length >= 7 ? Math.min(2, Math.floor(inputCore.length * 0.25)) : (inputCore.length >= 4 ? 1 : 0);
  if (maxDist > 0) {
    let bestDist = Infinity;
    let bestMatches = [];
    for (const [key, canonical] of vessels.entries()) {
      const targetCore = key.replace(VESSEL_PREFIX_RE, '').trim();
      const d = Math.min(editDistance(inputNorm, key), editDistance(inputCore, targetCore));
      if (d <= maxDist) {
        if (d < bestDist) { bestDist = d; bestMatches = [canonical]; }
        else if (d === bestDist) bestMatches.push(canonical);
      }
    }
    if (bestMatches.length === 1) return { status: 'suggested', canonical: bestMatches[0], source: 'fuzzy' };
  }

  if (inputCore.length >= 4 && !inputCore.includes(' ')) {
    const tokenMatches = [...vessels.entries()]
      .filter(([key]) => containsTerm(key, inputCore))
      .map(([, canonical]) => canonical);
    if (tokenMatches.length === 1) return { status: 'suggested', canonical: tokenMatches[0], source: 'token' };
  }

  return { status: 'unknown' };
}

function buildGlossaryIndex(config) {
  const glossaryByTax = new Map();
  for (const row of config?.glossary || []) {
    const rawTax = String(row.taxonomia || row['equipment class'] || row['classe do equipamento'] || '').trim();
    const key = norm(rawTax);
    if (!key) continue;
    const prev = glossaryByTax.get(key) || { rawTax, terms: [], bordo: '' };
    prev.terms.push(...glossaryTerms(row));
    if (row.bordo) prev.bordo = [prev.bordo, row.bordo].filter(Boolean).join('; ');
    glossaryByTax.set(key, prev);
  }
  return glossaryByTax;
}

function resolveClassFromGlossary(rawEq, glossaryByTax) {
  if (!isKnownValue(rawEq) || !glossaryByTax.size) return '';
  const eqNorm = norm(rawEq);
  const eqNum = detectNumber(eqNorm);
  const eqBaseNoNum = eqNorm.replace(/\b(?:no\.?\s*|#\s*)?0*\d+\b/g, ' ').replace(/\b(?:bombordo|portside|port|bb|boreste|starboard|stbd|be|vante|forward|fwd|re|aft)\b/g, ' ').replace(/\s+/g, ' ').trim();

  let matches = [...glossaryByTax.entries()].filter(([taxNorm, entry]) => {
    if (eqNorm === taxNorm) return true;
    const taxBase = taxNorm.replace(/\bno\.?\s*\d+\b/g, '').replace(/,\s*(?:alternator|elect\.?\s*motor)\b/g, '').replace(/\s+/g, ' ').trim();
    if (eqBaseNoNum && taxBase && (containsTerm(eqBaseNoNum, taxBase) || containsTerm(taxBase, eqBaseNoNum))) return true;
    return entry.terms.some(term => containsTerm(eqNorm, term) || (eqBaseNoNum && containsTerm(eqBaseNoNum, term)));
  });
  if (!matches.length) return '';
  // Sem correspondência na Taxonomia da embarcação, usa número explícito mas não presume que bombordo/boreste equivale a No.1/No.2.
  if (eqNum) {
    const byNum = matches.filter(([taxNorm]) => new RegExp(`\\b(?:no\\.?\\s*|#\\s*)0*${eqNum}\\b`).test(taxNorm));
    if (byNum.length) matches = byNum;
  }
  return matches.length === 1 ? matches[0][1].rawTax : '';
}

function enrichFromConfig(data, config) {
  if (!data || !config) return { ...data };
  const rawEq = isKnownValue(data.equipment) ? data.equipment : (isKnownValue(data.class) ? data.class : '');
  if (!isKnownValue(rawEq)) return { ...data };

  const glossaryByTax = buildGlossaryIndex(config);
  const result = { ...data };

  let vesselRows = [];
  if (config.taxonomy?.length && isKnownValue(data.vessel)) {
    const vesselNorm = norm(data.vessel);
    const vesselCore = vesselNorm.replace(VESSEL_PREFIX_RE, '').trim();
    vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === vesselNorm);
    if (!vesselRows.length) {
      const distinctVessels = [...new Set(config.taxonomy.map(row => norm(row.vessel || row.navio || row.embarcacao || row.nome)).filter(Boolean))];
      const fuzzy = distinctVessels.filter(v => v === vesselCore || v.replace(VESSEL_PREFIX_RE, '').trim() === vesselCore || v.endsWith(' ' + vesselNorm) || vesselNorm.endsWith(' ' + v));
      if (fuzzy.length === 1) {
        vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === fuzzy[0]);
      }
    }
  }

  if (!vesselRows.length) {
    if (!isKnownValue(result.class)) {
      const glossaryClass = resolveClassFromGlossary(rawEq, glossaryByTax);
      if (glossaryClass) result.class = glossaryClass;
    }
    return result;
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

  if (!candidates.length) {
    if (!isKnownValue(result.class)) {
      const glossaryClass = resolveClassFromGlossary(rawEq, glossaryByTax);
      if (glossaryClass) result.class = glossaryClass;
    }
    return result;
  }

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

function equipmentReferences(data, config) {
  const equipment = norm(data.equipment);
  const canonical = norm(data.class);
  if (!equipment) return [];
  const equipmentBase = equipment.replace(/\b(?:no\.?\s*|#\s*)?0*\d+\b/g, '').trim();
  return [...buildGlossaryIndex(config).values()].filter(entry => {
    return norm(entry.rawTax) === canonical || norm(entry.rawTax) === equipment ||
      entry.terms.some(term => containsTerm(equipment, term) || containsTerm(equipmentBase, term));
  }).slice(0, 20);
}

function listKnownVessels(config) {
  return [...knownVessels(config).values()];
}

function listKnownClasses(config) {
  const byNorm = new Map();
  for (const entry of buildGlossaryIndex(config).values()) {
    const key = norm(entry.rawTax);
    if (key && !byNorm.has(key)) byNorm.set(key, entry.rawTax);
  }
  for (const row of config?.taxonomy || []) {
    const raw = String(row['equipment class'] || row.taxonomia || row['classe do equipamento'] || '').trim();
    const key = norm(raw);
    if (key && !byNorm.has(key)) byNorm.set(key, raw);
  }
  return [...byNorm.values()];
}

function inspectTaxonomyMatch(data, config) {
  const rawEq = isKnownValue(data?.equipment) ? data.equipment : (isKnownValue(data?.class) ? data.class : '');
  const glossaryByTax = buildGlossaryIndex(config);
  let vesselRows = [];
  if (config?.taxonomy?.length && isKnownValue(data?.vessel)) {
    const vesselNorm = norm(data.vessel);
    const vesselCore = vesselNorm.replace(VESSEL_PREFIX_RE, '').trim();
    vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === vesselNorm);
    if (!vesselRows.length) {
      const distinctVessels = [...new Set(config.taxonomy.map(row => norm(row.vessel || row.navio || row.embarcacao || row.nome)).filter(Boolean))];
      const fuzzy = distinctVessels.filter(v => v === vesselCore || v.replace(VESSEL_PREFIX_RE, '').trim() === vesselCore || v.endsWith(' ' + vesselNorm) || vesselNorm.endsWith(' ' + v));
      if (fuzzy.length === 1) {
        vesselRows = config.taxonomy.filter(row => norm(row.vessel || row.navio || row.embarcacao || row.nome) === fuzzy[0]);
      }
    }
  }
  const vesselTaxonomy = vesselRows.map(row => ({
    class: String(row['equipment class'] || row.taxonomia || row['classe do equipamento'] || '').trim(),
    maker: String(row.maker || row.fabricante || '').trim(),
    model: String(row.model || row.modelo || '').trim()
  })).filter(row => row.class);
  if (!isKnownValue(rawEq)) {
    return { vesselHasTaxonomy: vesselRows.length > 0, vesselCandidates: [], glossaryMatches: [], vesselTaxonomy, hasNumber: false };
  }
  const eqNorm = norm(rawEq);
  const eqNum = detectNumber(eqNorm);
  const eqBaseNoNum = eqNorm.replace(/\b(?:no\.?\s*|#\s*)?0*\d+\b/g, ' ').replace(/\b(?:bombordo|portside|port|bb|boreste|starboard|stbd|be|vante|forward|fwd|re|aft)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const matchesEntry = (taxNorm, entry) => {
    if (!taxNorm) return false;
    if (eqNorm === taxNorm) return true;
    const taxBase = taxNorm.replace(/\bno\.?\s*\d+\b/g, '').replace(/,\s*(?:alternator|elect\.?\s*motor)\b/g, '').replace(/\s+/g, ' ').trim();
    if (eqBaseNoNum && taxBase && (containsTerm(eqBaseNoNum, taxBase) || containsTerm(taxBase, eqBaseNoNum))) return true;
    return Boolean(entry?.terms?.some(term => containsTerm(eqNorm, term) || (eqBaseNoNum && containsTerm(eqBaseNoNum, term))));
  };
  let matchingRows = vesselRows.filter(row => {
    const taxName = row['equipment class'] || row.taxonomia || row['classe do equipamento'] || '';
    const taxNorm = norm(taxName);
    return matchesEntry(taxNorm, glossaryByTax.get(taxNorm));
  });
  if (eqNum) {
    const byNum = matchingRows.filter(row => new RegExp(`\\b(?:no\\.?\\s*|#\\s*)0*${eqNum}\\b`).test(norm(row['equipment class'] || row.taxonomia || row['classe do equipamento'])));
    if (byNum.length) matchingRows = byNum;
  }
  const vesselCandidates = [...new Set(matchingRows.map(row => String(row['equipment class'] || row.taxonomia || row['classe do equipamento'] || '').trim()).filter(Boolean))];
  let glossaryEntries = [...glossaryByTax.entries()].filter(([taxNorm, entry]) => matchesEntry(taxNorm, entry));
  if (eqNum) {
    const byNum = glossaryEntries.filter(([taxNorm]) => new RegExp(`\\b(?:no\\.?\\s*|#\\s*)0*${eqNum}\\b`).test(taxNorm));
    if (byNum.length) glossaryEntries = byNum;
  }
  const glossaryMatches = [...new Set(glossaryEntries.map(([, entry]) => entry.rawTax).filter(Boolean))];
  return { vesselHasTaxonomy: vesselRows.length > 0, vesselCandidates, glossaryMatches, vesselTaxonomy, hasNumber: Boolean(eqNum) };
}

module.exports = {
  norm, containsTerm, rowsAsObjects, loadAlignmentConfig, enrichFromConfig,
  findVesselCandidate, equipmentReferences, editDistance,
  listKnownVessels, listKnownClasses, inspectTaxonomyMatch
};

