// Ganchos do editor de pós-produção — cole no começo do main.js do projeto (antes de montar a cena).
// O editor grava edit.json; a página o lê de forma síncrona, antes de qualquer constante derivada ser calculada.

// 1) ler o edit.json (com ?original=1 a página ignora as edições: é assim que o editor descobre os valores de fábrica)
const EDIT = (() => {
  if (location.search.includes('original=1')) return {};
  try { const x = new XMLHttpRequest(); x.open('GET', 'edit.json?' + Date.now(), false); x.send(); return x.status === 200 ? JSON.parse(x.responseText) : {}; }
  catch (e) { return {}; }
})();
const LAYER = (id, key, padrao) => { const l = (EDIT.layers || {})[id]; return l && l[key] !== undefined ? l[key] : padrao; };
const ON = id => LAYER(id, 'visible', true);

// 2) logo depois do objeto de tempos (aqui chamado T), aplicar os momentos movidos no editor
//    Object.entries((EDIT.timing || {}).T || {}).forEach(([k, v]) => { if (k in T) T[k] = v; });
// e, onde ficam os inícios das falas (VIDS = ids, VT = segundos):
//    VIDS.forEach((id, i) => { const v = ((EDIT.timing || {}).voz || {})[id]; if (typeof v === 'number') VT[i] = v; });

// 3) em cada camada desenhada: if (!ON('legendas')) return;   e   LAYER('legendas', 'escala', 1) para os ajustes

// 4) quando a página estiver pronta (antes de window.READY = true), dizer ao editor o que ele pode mudar:
//    window.EDITABLE = {
//      layers: [
//        { id: 'legendas', label: 'Legendas', obrigatorio: 'motivo, se houver', props: { escala: [0.7, 1.5, 0.05], deslocY: [-300, 120, 4] } },
//        { id: 'logo', label: 'Logo', props: { escala: [0.6, 2, 0.05] } },
//      ],
//      T: JSON.parse(JSON.stringify(T)),                       // os momentos-chave (números ou [início, fim])
//      voz: Object.fromEntries(VIDS.map((id, i) => [id, VT[i]])),
//      shots: [0, 3.2, 7.5],                                    // onde começa cada cena (para a faixa "Cenas")
//      dur: DUR,
//    };
