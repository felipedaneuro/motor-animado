"""Faixas para o editor de pós-produção — copie para a pasta do projeto e chame no fim do seu mix.py.

    from stems import ler_edicao, mixar_e_gravar
    EDIT = ler_edicao(HERE)                       # o edit.json que o editor grava (ou {})
    ...                                           # monte cada faixa como um array numpy (N, 2) a 48 kHz
    mix = mixar_e_gravar(HERE, EDIT, [('voz', voz, 'voz', 'Voz'), ('trilha', musica, 'trilha', 'Trilha'),
                                      ('clique', cliques, 'efeito', 'Cliques'), ...],
                         eventos=EV, dur=FILM, sr=SR)
    ...                                           # depois: compressão / limitador e out/mix.wav, como antes

Cada faixa é gravada em out/stems/<id>.m4a (para a prévia do editor) e out/stems/stems.json descreve todas.
Os volumes do editor (edit.json → audio) entram só no mix devolvido; as faixas gravadas ficam neutras.
Dica: grave cada tipo de efeito numa faixa própria (um dicionário {tipo: array}) para ter um fader por tipo.
"""
import json, os, subprocess
import numpy as np
import soundfile as sf


def ler_edicao(pasta):
    p = os.path.join(pasta, 'edit.json')
    return json.load(open(p)) if os.path.exists(p) else {}


def _ganho(aud, faixas, k):
    tracks = aud.get('tracks', {})
    solo = [f[0] for f in faixas if tracks.get(f[0], {}).get('solo')]
    tr = tracks.get(k, {})
    if tr.get('mute') or (solo and k not in solo):
        return 0.0
    return 10 ** (tr.get('db', 0) / 20)


def mixar_e_gravar(pasta, edit, faixas, eventos, dur, sr=48000, gravar=True, cauda=0.5):
    """faixas: [(id, array (N,2), tipo 'voz'|'trilha'|'efeito'|'ambiente', rótulo)]; eventos: a lista EV do events.json."""
    aud = edit.get('audio', {})
    n = faixas[0][1].shape[0]
    # o volume de cada fala vira um envelope sobre a faixa de voz (com a cauda da sala)
    env = np.ones(n)
    for e in eventos:
        if e.get('type') != 'vo':
            continue
        g = aud.get('clips', {}).get(e.get('id'), {}).get('db', 0)
        if g:
            a = int(e['t'] * sr); b = min(n, int((e['t'] + e.get('d', 0) + cauda) * sr)); env[a:b] = 10 ** (g / 20)
    k = max(1, int(0.02 * sr)); env = np.convolve(env, np.ones(k) / k, 'same')
    mix = sum((x * env[:, None] if tipo == 'voz' else x) * _ganho(aud, faixas, fid) for fid, x, tipo, _ in faixas)
    mix = mix * 10 ** (aud.get('master_db', 0) / 20)
    if gravar:
        sd = os.path.join(pasta, 'out', 'stems'); os.makedirs(sd, exist_ok=True); meta = []
        for fid, x, tipo, rotulo in faixas:
            wav = os.path.join(sd, fid + '.wav'); sf.write(wav, x.astype(np.float32), sr)
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', wav, '-c:a', 'aac', '-b:a', '160k', os.path.join(sd, fid + '.m4a')], check=True)
            os.remove(wav)
            meta.append({'id': fid, 'label': rotulo, 'kind': tipo, 'file': f'out/stems/{fid}.m4a',
                         'events': [round(e['t'], 3) for e in eventos if e.get('type') == fid]})
        clips = [{'id': e['id'], 't': e['t'], 'd': e.get('d', 0)} for e in eventos if e.get('type') == 'vo']
        json.dump({'dur': dur, 'sr': sr, 'stems': meta, 'clips': clips, 'timing': edit.get('timing', {})},
                  open(os.path.join(sd, 'stems.json'), 'w'), ensure_ascii=False, indent=1)
    return mix
