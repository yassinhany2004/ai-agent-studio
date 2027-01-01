import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrandGlyph, type GlyphName } from '../components/BrandGlyph';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  Cpu,
  Gamepad2,
  History,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Settings as SettingsIcon,
  Sparkles,
  Trophy,
  User,
  Users,
} from 'lucide-react';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx } from '../lib/format';
import type { GameCatalogEntry, GameMode, GamePublic, GameType } from '../../shared/types';
import type { I18nKey } from '../i18n';

const FALLBACK_CATALOG: GameCatalogEntry[] = [
  {
    id: 'tictactoe',
    nameEn: 'Tic-Tac-Toe',
    nameAr: 'إكس أو',
    taglineEn: 'Classic 3×3 duel — perfect minimax fallback.',
    taglineAr: 'مبارزة كلاسيكية 3×3 مع بديل محلي مثالي.',
    modes: ['human-vs-ai', 'ai-vs-ai', 'two-player'],
    emoji: '⭕',
  },
  {
    id: 'connect4',
    nameEn: 'Connect Four',
    nameAr: 'اربط أربعة',
    taglineEn: 'Drop discs, build a line of four before the AI does.',
    taglineAr: 'أسقط الأقراص واصنع خطاً من أربعة قبل الذكاء الاصطناعي.',
    modes: ['human-vs-ai', 'ai-vs-ai', 'two-player'],
    emoji: '🔴',
  },
  {
    id: '2048',
    nameEn: '2048',
    nameAr: '2048',
    taglineEn: 'Slide and merge tiles while the AI hunts for the best move.',
    taglineAr: 'حرّك ودمج المربعات بينما يبحث الذكاء الاصطناعي عن أفضل حركة.',
    modes: ['human-vs-ai', 'ai-vs-ai'],
    emoji: '🧩',
  },
];

/** Brand glyph per game id — the catalogue's emoji field stays the server contract. */
const GLYPH_BY_GAME: Record<string, GlyphName> = {
  tictactoe: 'ring',
  connect4: 'disc',
  '2048': 'puzzle',
};

const MODE_KEYS: Record<GameMode, I18nKey> = {
  'human-vs-ai': 'games.mode.vsAi',
  'ai-vs-ai': 'games.mode.aiVsAi',
  'two-player': 'games.mode.twoPlayers',
};

function modelKeyOf(m: { providerId: string; modelId: string }): string {
  return `${m.providerId}::${m.modelId}`;
}

function tileClass(value: number): string {
  if (value === 0) return 'g2048-tile empty';
  if (value <= 4) return `g2048-tile v${value}`;
  if (value <= 64) return `g2048-tile vMid`;
  if (value <= 512) return `g2048-tile vHigh`;
  return 'g2048-tile vMax';
}

export function GamesPage() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const draftModel = useApp((s) => s.draftModel);
  const booted = useApp((s) => s.booted);
  const openSettings = useApp((s) => s.openSettings);
  const pushToast = useApp((s) => s.pushToast);

  const [catalog, setCatalog] = useState<GameCatalogEntry[]>(FALLBACK_CATALOG);
  const [type, setType] = useState<GameType>('tictactoe');
  const [mode, setMode] = useState<GameMode>('human-vs-ai');
  const [modelKey, setModelKey] = useState<string>(() => {
    if (draftModel) return modelKeyOf(draftModel);
    return models[0] ? modelKeyOf(models[0]) : '';
  });
  const [game, setGame] = useState<GamePublic | null>(null);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [aiThinking, setAiThinking] = useState(false);
  const [autoPlay, setAutoPlay] = useState(true);
  const busyRef = useRef(false);
  const gameRef = useRef<GamePublic | null>(null);
  gameRef.current = game;

  const selectedModel = useMemo(() => {
    if (!modelKey) return null;
    const [providerId, modelId] = modelKey.split('::');
    return models.find((m) => m.providerId === providerId && m.modelId === modelId) || null;
  }, [modelKey, models]);

  const providerName = useCallback((providerId?: string | null) => providers.find((p) => p.id === providerId)?.name || '', [providers]);

  useEffect(() => {
    let alive = true;
    api
      .gamesCatalog()
      .then((res) => {
        if (alive && Array.isArray(res.games) && res.games.length) setCatalog(res.games);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!models.length) {
      setModelKey('');
      return;
    }
    const exists = models.some((m) => modelKeyOf(m) === modelKey);
    if (!exists) setModelKey(modelKeyOf(draftModel && models.some((m) => m.providerId === draftModel.providerId && m.modelId === draftModel.modelId) ? draftModel : models[0]));
  }, [models, draftModel, modelKey]);

  const startGame = useCallback(
    async (nextType: GameType = type, nextMode: GameMode = mode, nextKey: string = modelKey) => {
      if (starting) return;
      setStarting(true);
      try {
        const [providerId, modelId] = nextKey ? nextKey.split('::') : [null, null];
        const created = await api.createGame({ type: nextType, mode: nextMode, providerId, modelId });
        setGame(created);
        setAiThinking(false);
        setAutoPlay(true);
      } catch (err) {
        pushToast('error', apiErrorText(err, lang));
      } finally {
        setStarting(false);
      }
    },
    [type, mode, modelKey, starting, pushToast, lang],
  );

  // Create the initial game after boot; even with no models the local engine plays.
  useEffect(() => {
    if (!game && !starting && booted) void startGame('tictactoe', 'human-vs-ai', modelKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booted, models.length]);

  const runAiMove = useCallback(
    async (gameId: string) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setAiThinking(true);
      try {
        const [providerId, modelId] = modelKey ? modelKey.split('::') : [null, null];
        const updated = await api.gameAiMove(gameId, { providerId, modelId });
        if (gameRef.current?.id === updated.id) setGame(updated);
      } catch (err) {
        pushToast('error', apiErrorText(err, lang));
      } finally {
        busyRef.current = false;
        setBusy(false);
        setAiThinking(false);
      }
    },
    [modelKey, pushToast, lang],
  );

  const humanMove = useCallback(
    async (move: number | string) => {
      const current = gameRef.current;
      if (!current || busyRef.current || current.status !== 'playing') return;
      busyRef.current = true;
      setBusy(true);
      try {
        const updated = await api.gameMove(current.id, move);
        if (gameRef.current?.id === updated.id) setGame(updated);
        if (updated.status === 'playing' && updated.mode === 'human-vs-ai' && updated.turnPlayer === 'ai') {
          window.setTimeout(() => {
            busyRef.current = false;
            setBusy(false);
            void runAiMove(updated.id);
          }, 520);
          return;
        }
      } catch (err) {
        pushToast('error', apiErrorText(err, lang));
      }
      busyRef.current = false;
      setBusy(false);
    },
    [pushToast, lang, runAiMove],
  );

  // Auto-play loop for AI vs AI (paces moves so it is watchable).
  useEffect(() => {
    if (!game || game.mode !== 'ai-vs-ai' || game.status !== 'playing' || game.turnPlayer !== 'ai' || !autoPlay) return;
    const timer = window.setTimeout(() => {
      if (!busyRef.current && gameRef.current?.id === game.id) void runAiMove(game.id);
    }, 760);
    return () => window.clearTimeout(timer);
  }, [game, autoPlay, runAiMove]);

  // 2048 keyboard controls.
  useEffect(() => {
    if (!game || game.type !== '2048') return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      const current = gameRef.current;
      if (!current || current.type !== '2048' || current.status !== 'playing' || current.turnPlayer !== 'human') return;
      const map: Record<string, string> = {
        ArrowUp: 'up',
        ArrowDown: 'down',
        ArrowLeft: 'left',
        ArrowRight: 'right',
        w: 'up',
        s: 'down',
        a: 'left',
        d: 'right',
      };
      const dir = map[e.key];
      if (dir) {
        e.preventDefault();
        void humanMove(dir);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [game?.type, humanMove]);

  const chooseType = (next: GameType) => {
    if (next === type && game) return;
    const nextCatalogEntry = catalog.find((g) => g.id === next);
    const nextMode: GameMode = next === '2048' && mode === 'two-player' ? 'human-vs-ai' : mode;
    setType(next);
    setMode(nextMode);
    void startGame(next, nextMode, modelKey);
  };

  const chooseMode = (next: GameMode) => {
    setMode(next);
    void startGame(type, next, modelKey);
  };

  const chooseModel = (nextKey: string) => {
    setModelKey(nextKey);
  };

  const activeCatalog = catalog.find((g) => g.id === type) || FALLBACK_CATALOG[0];
  const humanCanMove = !!game && game.status === 'playing' && !busy && (game.turnPlayer === 'human' || game.turnPlayer === 'p1' || game.turnPlayer === 'p2');
  const isAiVsAi = game?.mode === 'ai-vs-ai';

  const statusText = useMemo(() => {
    if (!game) return '';
    if (game.status === 'draw') return t('games.result.draw');
    if (game.status === 'over') return t('games.result.over');
    if (game.status === 'won') {
      if (game.type === '2048') return t('games.result.reached2048');
      if (game.mode === 'human-vs-ai') return game.winner === 'X' ? t('games.result.youWin') : t('games.result.aiWins');
      if (game.mode === 'ai-vs-ai') return `${t('games.result.aiWins')} (${game.winner})`;
      return `${t('games.result.playerWins')} ${game.winner === 'X' ? 'P1' : 'P2'}`;
    }
    if (game.turnPlayer === 'ai') return t('games.turn.ai');
    if (game.turnPlayer === 'p1') return t('games.turn.p1');
    if (game.turnPlayer === 'p2') return t('games.turn.p2');
    return t('games.turn.you');
  }, [game, t]);

  const lastAiModel = game?.lastAi?.providerId ? providerName(game.lastAi.providerId) || game.lastAi.modelId : '';

  return (
    <div className="page feature-page games-page">
      <div className="feature-hero games-hero">
        <div className="feature-hero-orb" aria-hidden="true" />
        <div className="feature-hero-copy">
          <span className="feature-kicker">
            <Gamepad2 size={14} /> {t('games.kicker')}
          </span>
          <h1 className="feature-title">{t('games.title')}</h1>
          <p className="feature-subtitle">{t('games.subtitle')}</p>
        </div>
        <div className="feature-hero-badges">
          <span className="feature-badge">
            <Sparkles size={13} /> {t('games.badgeModels')}
          </span>
          <span className="feature-badge">
            <Cpu size={13} /> {t('games.badgeLocal')}
          </span>
        </div>
      </div>

      <div className="games-config glass-card">
        <div className="games-config-group">
          <span className="feature-label">{t('games.chooseGame')}</span>
          <div className="games-type-grid">
            {catalog.map((item) => (
              <button
                key={item.id}
                type="button"
                className={cx('game-type-card', type === item.id && 'active')}
                onClick={() => chooseType(item.id)}
                disabled={starting}
              >
                <BrandGlyph name={GLYPH_BY_GAME[item.id] ?? 'spark'} size={26} className="game-type-glyph" />
                <span className="game-type-copy">
                  <strong>{lang === 'ar' ? item.nameAr : item.nameEn}</strong>
                  <small>{lang === 'ar' ? item.taglineAr : item.taglineEn}</small>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="games-config-row">
          <div className="games-config-group">
            <span className="feature-label">{t('games.modeLabel')}</span>
            <div className="seg-control games-mode-seg">
              {activeCatalog.modes.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={cx(mode === m && 'active')}
                  onClick={() => chooseMode(m)}
                  disabled={starting}
                >
                  {m === 'human-vs-ai' && <User size={13} />}
                  {m === 'ai-vs-ai' && <Bot size={13} />}
                  {m === 'two-player' && <Users size={13} />}
                  {t(MODE_KEYS[m])}
                </button>
              ))}
            </div>
          </div>
          <div className="games-config-group games-model-group">
            <span className="feature-label">{t('games.modelLabel')}</span>
            {models.length > 0 ? (
              <select className="select games-model-select" value={modelKey} onChange={(e) => chooseModel(e.target.value)}>
                {models.map((m) => (
                  <option key={`${m.providerId}-${m.modelId}`} value={modelKeyOf(m)}>
                    {m.displayName || m.modelId} · {providerName(m.providerId) || m.providerId}
                  </option>
                ))}
              </select>
            ) : (
              <button type="button" className="games-nomodel" onClick={() => openSettings('providers')}>
                <SettingsIcon size={14} /> {t('games.noModel')}
              </button>
            )}
          </div>
          <div className="games-config-actions">
            {isAiVsAi && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setAutoPlay((v) => !v)}>
                {autoPlay ? <Pause size={14} /> : <Play size={14} />} {autoPlay ? t('games.pauseAuto') : t('games.resumeAuto')}
              </button>
            )}
            <button type="button" className="btn btn-outline btn-sm" onClick={() => void startGame(type, mode, modelKey)} disabled={starting}>
              <RotateCcw size={14} /> {t('games.newGame')}
            </button>
          </div>
        </div>
      </div>

      <div className="games-layout">
        <div className={cx('games-board-panel glass-card', `game-${type}`)}>
          <div className="games-board-head">
            <div className={cx('games-turn-badge', game?.status === 'playing' && 'live', game?.status && game.status !== 'playing' && 'finished')}>
              {game?.status === 'playing' && <span className="pulse-dot" />}
              {game?.status === 'won' || game?.status === 'draw' ? <Trophy size={15} /> : <Gamepad2 size={15} />}
              <span>{game ? statusText : t('common.loading')}</span>
            </div>
            {game?.status === 'playing' && game.mode === 'human-vs-ai' && game.type !== '2048' && (
              <span className="games-side-pill">
                {t('games.youPlay')} <b>{game.humanSide}</b>
              </span>
            )}
            {aiThinking && (
              <span className="games-thinking">
                <Loader2 size={14} className="spin" /> {t('games.aiThinking')}
              </span>
            )}
          </div>

          <div className="games-board-wrap">
            {!game ? (
              <div className="games-loading">
                <Loader2 size={28} className="spin" />
                <span>{t('common.loading')}</span>
              </div>
            ) : game.type === 'tictactoe' ? (
              <TicTacToeBoard game={game} disabled={!humanCanMove} onMove={(i) => void humanMove(i)} />
            ) : game.type === 'connect4' ? (
              <Connect4Board game={game} disabled={!humanCanMove} onMove={(c) => void humanMove(c)} />
            ) : (
              <Game2048Board game={game} disabled={!humanCanMove} onMove={(dir) => void humanMove(dir)} />
            )}

            {game && game.status !== 'playing' && (
              <div className="games-overlay">
                <div className="games-overlay-card">
                  <span className="games-overlay-icon">
                    <Trophy size={26} />
                  </span>
                  <strong>{statusText}</strong>
                  <p>
                    {game.type === '2048'
                      ? t('games.overFinalScore', { score: (game.state as any).score ?? 0, moves: (game.state as any).moves ?? 0 })
                      : t('games.overSummary', { moves: (game.history?.length ?? 0) })}
                  </p>
                  <button type="button" className="btn btn-primary" onClick={() => void startGame(type, mode, modelKey)}>
                    <RotateCcw size={15} /> {t('games.playAgain')}
                  </button>
                </div>
              </div>
            )}
          </div>

          {game?.type === '2048' && (
            <div className="g2048-pad">
              <div className="g2048-pad-info">
                <span>
                  {t('games.score')}: <b>{(game.state as any).score ?? 0}</b>
                </span>
                <span>
                  {t('games.moves')}: <b>{(game.state as any).moves ?? 0}</b>
                </span>
              </div>
              <div className="g2048-dpad" role="group" aria-label={t('games.dpad')}>
                <button type="button" className="g2048-dir up" disabled={!humanCanMove} onClick={() => void humanMove('up')} aria-label="up">
                  <ArrowUp size={18} />
                </button>
                <button type="button" className="g2048-dir left" disabled={!humanCanMove} onClick={() => void humanMove('left')} aria-label="left">
                  <ArrowLeft size={18} />
                </button>
                <span className="g2048-dpad-center" />
                <button type="button" className="g2048-dir right" disabled={!humanCanMove} onClick={() => void humanMove('right')} aria-label="right">
                  <ArrowRight size={18} />
                </button>
                <button type="button" className="g2048-dir down" disabled={!humanCanMove} onClick={() => void humanMove('down')} aria-label="down">
                  <ArrowDown size={18} />
                </button>
              </div>
              {game.mode === 'human-vs-ai' && <span className="g2048-hint">{t('games.2048Hint')}</span>}
            </div>
          )}
        </div>

        <aside className="games-side">
          <div className="glass-card games-ai-card">
            <div className="games-side-title">
              <Bot size={16} /> {t('games.aiCorner')}
            </div>
            {models.length === 0 ? (
              <div className="games-ai-empty">
                <p>{t('games.noModelDesc')}</p>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => openSettings('providers')}>
                  <SettingsIcon size={14} /> {t('games.openProviders')}
                </button>
              </div>
            ) : (
              <div className="games-ai-model">
                <span className="games-ai-avatar">
                  <Bot size={18} />
                </span>
                <div>
                  <strong>{selectedModel?.displayName || selectedModel?.modelId || t('games.noModel')}</strong>
                  <small>{selectedModel ? providerName(selectedModel.providerId) : ''}</small>
                </div>
              </div>
            )}
            {game?.lastAi ? (
              <div className={cx('games-ai-last', game.lastAi.source === 'model' ? 'is-model' : 'is-local')}>
                <span className="games-ai-source">
                  {game.lastAi.source === 'model' ? <Sparkles size={13} /> : <Cpu size={13} />}
                  {game.lastAi.source === 'model' ? t('games.source.model') : t('games.source.local')}
                  {typeof game.lastAi.latencyMs === 'number' && <em>{game.lastAi.latencyMs} ms</em>}
                </span>
                {lastAiModel && game.lastAi.source === 'model' && <span className="games-ai-model-name">{lastAiModel} · {game.lastAi.modelId}</span>}
                {game.lastAi.note && <p className="games-ai-note">{game.lastAi.note}</p>}
              </div>
            ) : (
              <p className="games-ai-idle">{t('games.aiIdle')}</p>
            )}
          </div>

          <div className="glass-card games-history-card">
            <div className="games-side-title">
              <History size={16} /> {t('games.history')}
              <span className="games-history-count">{game?.history?.length ?? 0}</span>
            </div>
            {game && (game.history?.length ?? 0) > 0 ? (
              <ol className="games-history-list">
                {[...game.history]
                  .reverse()
                  .slice(0, 12)
                  .map((h, i) => (
                    <li key={`${h.at}-${i}`} className={cx('games-history-item', `src-${h.source}`, `ply-${h.player}`)}>
                      <span className="games-history-player">{h.player === 'X' || h.player === 'O' || h.player === 'AI' ? h.player : h.player.slice(0, 1)}</span>
                      <span className="games-history-notation">{h.notation}</span>
                      <span className="games-history-source">
                        {h.source === 'model' ? <Sparkles size={12} /> : h.source === 'fallback' ? <Cpu size={12} /> : <User size={12} />}
                      </span>
                    </li>
                  ))}
              </ol>
            ) : (
              <p className="games-ai-idle">{t('games.noMoves')}</p>
            )}
          </div>

          <div className="glass-card games-tip-card">
            <Sparkles size={15} />
            <p>{t('games.tip')}</p>
          </div>
        </aside>
      </div>
    </div>
  );
}

function TicTacToeBoard({ game, disabled, onMove }: { game: GamePublic; disabled: boolean; onMove: (index: number) => void }) {
  const state = game.state as Extract<GamePublic['state'], { type: 'tictactoe' }>;
  const winning = new Set(state.winningLine || []);
  return (
    <div className="ttt-board" role="grid" aria-label="Tic Tac Toe">
      {(state.board ?? []).map((cell, i) => (
        <button
          key={i}
          type="button"
          className={cx('ttt-cell', cell && `is-${cell.toLowerCase()}`, winning.has(i) && 'is-winning')}
          onClick={() => onMove(i)}
          disabled={disabled || !!cell || !!state.winner}
          aria-label={String(i + 1)}
        >
          {cell === 'X' && (
            <svg viewBox="0 0 100 100" className="ttt-mark x" aria-hidden="true">
              <line x1="22" y1="22" x2="78" y2="78" />
              <line x1="78" y1="22" x2="22" y2="78" />
            </svg>
          )}
          {cell === 'O' && (
            <svg viewBox="0 0 100 100" className="ttt-mark o" aria-hidden="true">
              <circle cx="50" cy="50" r="28" />
            </svg>
          )}
        </button>
      ))}
    </div>
  );
}

function Connect4Board({ game, disabled, onMove }: { game: GamePublic; disabled: boolean; onMove: (col: number) => void }) {
  const state = game.state as Extract<GamePublic['state'], { type: 'connect4' }>;
  const winKeys = new Set((state.winningCells || []).map(([c, r]) => `${c}:${r}`));
  return (
    <div className="c4-board" role="grid" aria-label="Connect Four">
      {Array.from({ length: 7 }).map((_, c) => (
        <button
          key={c}
          type="button"
          className="c4-col"
          onClick={() => onMove(c)}
          disabled={disabled || (state.columns?.[c]?.length ?? 0) >= 6 || !!state.winner}
          aria-label={`column ${c + 1}`}
        >
          {[5, 4, 3, 2, 1, 0].map((r) => {
            const disc = state.columns?.[c]?.[r] || null;
            return (
              <span key={r} className={cx('c4-cell', disc && `is-${disc.toLowerCase()}`, winKeys.has(`${c}:${r}`) && 'is-winning')}>
                {disc && <span className={cx('c4-disc', disc.toLowerCase())} />}
              </span>
            );
          })}
        </button>
      ))}
    </div>
  );
}

function Game2048Board({ game, disabled }: { game: GamePublic; disabled: boolean; onMove: (dir: string) => void }) {
  const state = game.state as Extract<GamePublic['state'], { type: '2048' }>;
  return (
    <div className="g2048-board" role="grid" aria-label="2048">
      {(state.board ?? []).flatMap((row, r) =>
        row.map((value, c) => (
          <div key={`${r}-${c}`} className={tileClass(value)}>
            {value > 0 ? value : ''}
          </div>
        )),
      )}
      {disabled && (
        <div className="g2048-lock" aria-hidden="true">
          {game.mode === 'ai-vs-ai' ? 'AI' : game.status === 'playing' ? '…' : ''}
        </div>
      )}
    </div>
  );
}
