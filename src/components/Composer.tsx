import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FileText, Image as ImageIcon, Paperclip, Puzzle, Sparkles, Square, X } from 'lucide-react';
import { useApp } from '../store';
import { VoiceBar } from './VoiceBar';
import { cx, formatTokens } from '../lib/format';
import { estimateAttachmentTokens, estimateTokens } from '../../shared/tokens';
import type { Attachment } from '../../shared/types';

/** One entry in the composer's `/` menu: a skill, or a command contributed by a plugin. */
type SlashItem = {
  key: string;
  kind: 'skill' | 'command';
  slug: string;
  name: string;
  description: string;
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENTS = 8;
const MAX_IMAGES = 4;
const MAX_TEXT_CHARS = 60_000;
const MAX_TEXT_TOTAL = 120_000;
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'];

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('read failed'));
    fr.readAsDataURL(file);
  });
}

function bytesToBase64Size(dataUrl: string): number {
  const idx = dataUrl.indexOf(',');
  const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

export function Composer() {
  const t = useApp((s) => s.t);
  const draft = useApp((s) => s.draft);
  const setDraft = useApp((s) => s.setDraft);
  const attachments = useApp((s) => s.draftAttachments);
  const addAttachments = useApp((s) => s.addDraftAttachments);
  const removeAttachment = useApp((s) => s.removeDraftAttachment);
  const skills = useApp((s) => s.skills);
  const plugins = useApp((s) => s.plugins);
  const liveActive = useApp((s) => s.live.active);
  const sending = useApp((s) => s.sending);
  const stopping = useApp((s) => s.stopping);
  const modelsCount = useApp((s) => s.models.length);
  const sendMessage = useApp((s) => s.sendMessage);
  const stopRun = useApp((s) => s.stopRun);
  const pushToast = useApp((s) => s.pushToast);
  const setView = useApp((s) => s.setView);
  const setSettingsTab = useApp((s) => s.setSettingsTab);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const textInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [caret, setCaret] = useState(0);
  const [suppressSlash, setSuppressSlash] = useState(false);

  const enabledSkills = useMemo(() => skills.filter((s) => s.enabled), [skills]);
  // A disabled plugin contributes nothing, so its commands leave the menu with it.
  const pluginCommands = useMemo(
    () => plugins.filter((p) => p.enabled).flatMap((p) => p.commands.map((c) => ({ ...c, pluginName: p.name }))),
    [plugins],
  );

  // "/slug" autocomplete at the current caret position.
  const slashMatch = useMemo(() => {
    if (suppressSlash || caret <= 0) return null;
    const before = draft.slice(0, caret);
    const m = /(^|\s)\/([\w-]*)$/.exec(before);
    if (!m) return null;
    return { start: caret - m[2].length - 1, query: m[2].toLowerCase() };
  }, [draft, caret, suppressSlash]);

  useEffect(() => {
    setSuppressSlash(false);
  }, [draft, caret]);

  const menuItems = useMemo<SlashItem[]>(() => {
    if (!slashMatch) return [];
    const q = slashMatch.query;
    const skillItems: SlashItem[] = enabledSkills
      .filter((s) => !q || s.slug.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
      .slice(0, 6)
      .map((s) => ({ key: `skill:${s.id}`, kind: 'skill', slug: s.slug, name: s.name, description: s.description }));
    const commandItems: SlashItem[] = pluginCommands
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 6)
      .map((c) => ({
        key: `cmd:${c.name}`,
        kind: 'command',
        slug: c.name,
        name: c.name,
        description: c.description || c.argumentHint,
      }));
    return [...skillItems, ...commandItems];
  }, [slashMatch, enabledSkills, pluginCommands]);

  useEffect(() => {
    setSkillIndex(0);
  }, [slashMatch?.query]);

  // Auto-grow textarea.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  const tokensEst = useMemo(() => {
    let n = draft.trim() ? estimateTokens(draft) : 0;
    for (const a of attachments) n += estimateAttachmentTokens(a) + 6;
    return n;
  }, [draft, attachments]);

  const applyItem = (item: SlashItem) => {
    if (!slashMatch) return;
    const before = draft.slice(0, slashMatch.start);
    const after = draft.slice(caret);
    const next = `${before}/${item.slug} ${after.replace(/^\s+/, '')}`;
    setDraft(next);
    const pos = before.length + item.slug.length + 2;
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const submit = async () => {
    if (liveActive || sending) return;
    if (!modelsCount) {
      pushToast('warning', t('chat.noModelTitle'));
      return;
    }
    if (!draft.trim() && attachments.length === 0) return;
    const ok = await sendMessage(draft, attachments);
    if (ok) {
      setCaret(0);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.style.height = 'auto';
          el.focus();
        }
      });
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (menuItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSkillIndex((i) => (i + 1) % menuItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSkillIndex((i) => (i - 1 + menuItems.length) % menuItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyItem(menuItems[Math.min(skillIndex, menuItems.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSuppressSlash(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      if (liveActive) return;
      e.preventDefault();
      void submit();
    }
  };

  const handleFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    const next: Attachment[] = [];
    let textTotal = attachments.filter((a) => a.type === 'text').reduce((sum, a) => sum + (a.text?.length || 0), 0);
    let imageCount = attachments.filter((a) => a.type === 'image').length;
    let added = 0;
    for (const file of list) {
      if (attachments.length + next.length >= MAX_ATTACHMENTS) {
        pushToast('warning', t('chat.maxAttachments', { n: MAX_ATTACHMENTS }));
        break;
      }
      const mime = (file.type || '').toLowerCase();
      const name = file.name || 'file';
      if (IMAGE_MIMES.includes(mime) || /\.(png|jpe?g|webp|gif)$/i.test(name)) {
        if (imageCount >= MAX_IMAGES) {
          pushToast('warning', t('chat.maxImages', { n: MAX_IMAGES }));
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          pushToast('error', `${t('chat.attachmentTooLarge')} (${name})`);
          continue;
        }
        try {
          const dataUrl = await readAsDataUrl(file);
          const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : IMAGE_MIMES.includes(mime) ? mime : dataUrl.slice(5, dataUrl.indexOf(';'));
          const size = bytesToBase64Size(dataUrl);
          if (size > MAX_IMAGE_BYTES) {
            pushToast('error', `${t('chat.attachmentTooLarge')} (${name})`);
            continue;
          }
          next.push({ type: 'image', name, mime: normalizedMime, size, dataUrl: `data:${normalizedMime};base64,${dataUrl.slice(dataUrl.indexOf(',') + 1)}` });
          imageCount++;
          added++;
        } catch {
          pushToast('error', t('chat.fileUnreadable', { name }));
        }
      } else {
        // Treat as a text file. Binary detection: NUL byte in first chunk.
        try {
          const buf = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
          const bytes = new Uint8Array(buf);
          let hasNul = false;
          const checkLen = Math.min(bytes.length, 8192);
          for (let i = 0; i < checkLen; i++) {
            if (bytes[i] === 0) {
              hasNul = true;
              break;
            }
          }
          if (hasNul) {
            pushToast('error', `${t('chat.imageNotSupported')} (${name})`);
            continue;
          }
          const raw = await file.text();
          if (raw.length > MAX_TEXT_CHARS || textTotal + raw.length > MAX_TEXT_TOTAL) {
            pushToast('error', `${t('chat.attachmentTooLarge')} (${name})`);
            continue;
          }
          textTotal += raw.length;
          next.push({ type: 'text', name, mime: mime || 'text/plain', size: new Blob([raw]).size, text: raw });
          added++;
        } catch {
          pushToast('error', t('chat.fileUnreadable', { name }));
        }
      }
    }
    if (next.length) {
      addAttachments(next);
      if (added) pushToast('success', t('chat.attachmentAdded'));
    }
  };

  const noModel = modelsCount === 0;

  const sendSpoken = (text: string) => {
    if (liveActive || sending) return;
    if (!modelsCount) {
      pushToast('warning', t('chat.noModelTitle'));
      return;
    }
    setCaret(0);
    void sendMessage(text, []);
  };

  return (
    <div className="composer-wrap sk-composer">
      <VoiceBar onCommitSend={sendSpoken} />
      {noModel && (
        <div className="composer-banner" role="status">
          <Sparkles size={15} />
          <span>{t('chat.noModelBanner')}</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setSettingsTab('providers');
              setView('settings');
            }}
          >
            {t('chat.noModelBannerCta')}
          </button>
        </div>
      )}
      <div
        className={cx('composer', dragOver && 'drag-over', liveActive && 'is-running', noModel && 'is-locked')}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer?.files?.length) void handleFiles(e.dataTransfer.files);
        }}
      >
        {menuItems.length > 0 && slashMatch && (
          <div className="composer-skill-menu" role="listbox" aria-label={t('skills.title')}>
            <div className="skill-menu-head">
              <Puzzle size={13} /> {t('skills.title')} + Plugins — <span>/</span>
            </div>
            {menuItems.map((item, i) => (
              <button
                key={item.key}
                type="button"
                role="option"
                aria-selected={i === skillIndex}
                className={cx('skill-menu-item', i === skillIndex && 'active')}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyItem(item);
                }}
                onMouseEnter={() => setSkillIndex(i)}
              >
                <span className="skill-menu-slug">/{item.slug}</span>
                <span className="skill-menu-name">
                  {item.kind === 'command' ? `${item.name} · plugin` : item.name}
                </span>
                <span className="skill-menu-desc">{item.description}</span>
              </button>
            ))}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((a, i) => (
              <div key={`${a.name}-${i}`} className={cx('att-chip', a.type === 'image' && 'image')}>
                {a.type === 'image' && a.dataUrl ? (
                  <img src={a.dataUrl} alt={a.name} className="att-thumb" />
                ) : a.type === 'image' ? (
                  <ImageIcon size={15} />
                ) : (
                  <FileText size={15} />
                )}
                <span className="att-name" title={a.name}>
                  {a.name}
                </span>
                <button type="button" className="att-remove" onClick={() => removeAttachment(i)} aria-label={t('chat.removeAttachment')}>
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="composer-row">
          <div className="composer-tools">
            <button
              type="button"
              className="icon-btn composer-tool"
              onClick={() => imageInputRef.current?.click()}
              title={t('chat.attachImage')}
              aria-label={t('chat.attachImage')}
            >
              <ImageIcon size={18} />
            </button>
            <button
              type="button"
              className="icon-btn composer-tool"
              onClick={() => textInputRef.current?.click()}
              title={t('chat.attachText')}
              aria-label={t('chat.attachText')}
            >
              <Paperclip size={18} />
            </button>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void handleFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={textInputRef}
              type="file"
              accept=".txt,.md,.markdown,.json,.csv,.log,.xml,.yaml,.yml,.js,.ts,.tsx,.jsx,.py,.java,.kt,.html,.css,.sh,.smali,.toml,.ini,.sql,text/*,application/json"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void handleFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
          <textarea
            ref={textareaRef}
            className="composer-input sk-composer__input"
            value={draft}
            rows={1}
            onChange={(e) => {
              setDraft(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onKeyDown={onKeyDown}
            onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            placeholder={t('chat.placeholder')}
            aria-label={t('chat.placeholder')}
            dir="auto"
            disabled={noModel}
          />
          {liveActive ? (
            <button
              type="button"
              className="send-btn stop sk-composer__send"
              onClick={() => void stopRun()}
              disabled={stopping}
              title={t('chat.stop')}
              aria-label={t('chat.stop')}
            >
              <Square size={15} fill="currentColor" />
              <span className="hide-mobile-sm">{stopping ? t('chat.stopping') : t('chat.stop')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="send-btn sk-composer__send"
              onClick={() => void submit()}
              disabled={noModel || (!draft.trim() && attachments.length === 0) || sending}
              title={t('chat.send')}
              aria-label={t('chat.send')}
            >
              <ArrowUp size={18} />
            </button>
          )}
        </div>

        <div className="composer-foot">
          <span className="composer-hint hide-mobile">{liveActive ? t('chat.activeRun') : t('chat.placeholderHint')}</span>
          {tokensEst > 0 && <span className="composer-tokens">{t('chat.tokensEst', { tokens: formatTokens(tokensEst) })}</span>}
        </div>
      </div>
      {dragOver && <div className="drop-hint">{t('chat.dropFiles')}</div>}
    </div>
  );
}
