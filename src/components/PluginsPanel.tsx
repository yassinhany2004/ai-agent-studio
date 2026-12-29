import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileJson, Link2, Loader2, Package, Puzzle, ShieldAlert, Trash2, XCircle } from 'lucide-react';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx } from '../lib/format';
import type { PluginCatalogEntry, PluginPublic } from '../../shared/types';

/** Permissions a reader should stop and look at before enabling anything. */
function riskyPermission(permission: string): boolean {
  return permission.startsWith('network:') || permission.startsWith('filesystem:') || permission === 'mcp';
}

function permissionLabel(permission: string, ar: boolean): string {
  if (permission.startsWith('network:')) {
    const host = permission.slice('network:'.length);
    return ar ? `شبكة: ${host}` : `network: ${host}`;
  }
  if (permission === 'filesystem:read') return ar ? 'قراءة ملفات مساحة العمل' : 'read workspace files';
  if (permission === 'filesystem:write') return ar ? 'كتابة ملفات مساحة العمل' : 'write workspace files';
  if (permission === 'mcp') return ar ? 'ربط سيرفر MCP خارجي' : 'connect an external MCP server';
  if (permission === 'clipboard') return ar ? 'الحافظة' : 'clipboard';
  return permission;
}

export function PluginsPanel() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = useCallback((en: string, arabic: string) => (ar ? arabic : en), [ar]);
  const plugins = useApp((s) => s.plugins);
  const refreshPlugins = useApp((s) => s.refreshPlugins);
  const pushToast = useApp((s) => s.pushToast);

  const [catalog, setCatalog] = useState<PluginCatalogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    try {
      setCatalog(await api.listPluginCatalog());
    } catch {
      /* the installed list still works without the catalog */
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const installedSlugs = useMemo(() => new Set(plugins.map((p) => p.slug)), [plugins]);

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await work();
      await refreshPlugins();
      await loadCatalog();
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const install = (body: { manifest?: unknown; url?: string; catalogId?: string }, key: string) =>
    run(key, async () => {
      const plugin = await api.installPlugin(body);
      setOpenId(plugin.id);
      pushToast('success', L(`Installed ${plugin.name} — review it, then enable.`, `تم تثبيت ${plugin.name} — راجعه ثم فعّله.`));
    });

  const onFile = async (file: File) => {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError(L('That file is not valid JSON.', 'الملف ده مش JSON صالح.'));
      return;
    }
    await install({ manifest: parsed }, 'file');
  };

  const toggle = (plugin: PluginPublic, enable: boolean) =>
    run(plugin.id, async () => {
      await api.setPluginEnabled(plugin.id, enable, false);
      pushToast('success', enable ? L('Plugin enabled', 'تم تفعيل الإضافة') : L('Plugin disabled', 'تم تعطيل الإضافة'));
    });

  const approveAndEnable = (plugin: PluginPublic) =>
    run(plugin.id, async () => {
      await api.setPluginEnabled(plugin.id, true, true);
      setConfirmId(null);
      pushToast('success', L('Permissions approved and plugin enabled', 'تمت الموافقة على الصلاحيات وتفعيل الإضافة'));
    });

  const uninstall = (plugin: PluginPublic) =>
    run(plugin.id, async () => {
      await api.uninstallPlugin(plugin.id);
      setOpenId(null);
      pushToast('success', L('Plugin removed', 'تم حذف الإضافة'));
    });

  return (
    <div className="plugins-panel">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <h3>
              <Puzzle size={16} /> {L('Plugins', 'الإضافات')}
            </h3>
            <p className="hint">
              {L(
                'A plugin adds slash commands, tools, prompt packs and MCP servers. It never runs code on the server, and it only gets the permissions you approve here.',
                'الإضافة بتضيف أوامر و أدوات و حزم تعليمات و سيرفرات MCP. مفيش كود بيتنفّذ على السيرفر، ومالهاش صلاحيات غير اللي توافق عليها هنا.',
              )}
            </p>
          </div>
        </div>

        <div className="mcp-add">
          <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
            {busy === 'file' ? <Loader2 size={14} className="spin" /> : <FileJson size={14} />} {L('Install from file', 'تثبيت من ملف')}
            <input
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void onFile(file);
              }}
            />
          </label>
          <input
            className="input mono"
            dir="ltr"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/plugin.json"
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy === 'url' || !/^https?:\/\//.test(url.trim())}
            onClick={() => {
              const target = url.trim();
              setUrl('');
              void install({ url: target }, 'url');
            }}
          >
            {busy === 'url' ? <Loader2 size={14} className="spin" /> : <Link2 size={14} />} {L('Install from link', 'تثبيت من رابط')}
          </button>
        </div>

        {error && (
          <div className="inline-error">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

        {plugins.length === 0 && <p className="hint">{L('No plugins installed yet.', 'مفيش إضافات متسطّبة لسه.')}</p>}

        <ul className="mcp-list">
          {plugins.map((plugin) => {
            const open = openId === plugin.id;
            const risky = plugin.permissions.filter(riskyPermission);
            return (
              <li key={plugin.id} className="mcp-item">
                <div className="mcp-item-head">
                  <div>
                    <strong>
                      <Package size={14} /> {plugin.name}
                    </strong>{' '}
                    <span className="hint mono">v{plugin.version}</span>{' '}
                    <span className={cx('mcp-badge', plugin.enabled ? 'ok' : 'idle')}>
                      {plugin.enabled ? L('enabled', 'مفعّلة') : L('disabled', 'معطّلة')}
                    </span>
                    {plugin.needsReview && (
                      <span className="mcp-badge idle">
                        <ShieldAlert size={12} /> {L('needs review', 'محتاجة مراجعة')}
                      </span>
                    )}
                    <div className="mcp-url">
                      {plugin.description || L('No description', 'بدون وصف')}
                      {plugin.author ? ` · ${plugin.author}` : ''}
                    </div>
                  </div>
                  <div className="mcp-actions">
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => setOpenId(open ? null : plugin.id)}>
                      {open ? L('Hide details', 'إخفاء التفاصيل') : L('Details', 'التفاصيل')}
                    </button>
                    {plugin.enabled ? (
                      <button type="button" className="btn btn-outline btn-sm" disabled={busy === plugin.id} onClick={() => void toggle(plugin, false)}>
                        {busy === plugin.id ? <Loader2 size={13} className="spin" /> : <XCircle size={13} />} {L('Disable', 'تعطيل')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy === plugin.id}
                        onClick={() => {
                          if (plugin.permissions.length > 0 || plugin.needsReview) setConfirmId(plugin.id);
                          else void toggle(plugin, true);
                        }}
                      >
                        {busy === plugin.id ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />} {L('Enable', 'تفعيل')}
                      </button>
                    )}
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy === plugin.id} onClick={() => void uninstall(plugin)} title={L('Uninstall', 'إزالة')}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {plugin.lastError && (
                  <div className="inline-error">
                    <AlertTriangle size={14} />
                    <span>{plugin.lastError}</span>
                  </div>
                )}

                {confirmId === plugin.id && (
                  <div className="settings-card" style={{ marginTop: 8 }}>
                    <h4>
                      <ShieldAlert size={15} /> {L('This plugin will be allowed to:', 'الإضافة دي هيكون مسموح لها بـ:')}
                    </h4>
                    <ul className="mcp-tools">
                      {(plugin.permissions.length ? plugin.permissions : ['none']).map((permission) => (
                        <li key={permission}>
                          <code>{permissionLabel(permission, ar)}</code>
                          {riskyPermission(permission) && (
                            <span>
                              {L(
                                'Reaches outside the app: read this before enabling.',
                                'بتوصل لحاجة خارج التطبيق: اقرأ ده قبل التفعيل.',
                              )}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                    <div className="mcp-actions">
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy === plugin.id} onClick={() => void approveAndEnable(plugin)}>
                        {busy === plugin.id ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />}{' '}
                        {L('Allow and enable', 'موافق وفعّل')}
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmId(null)}>
                        {L('Cancel', 'إلغاء')}
                      </button>
                    </div>
                  </div>
                )}

                {open && (
                  <div className="plugin-detail">
                    <p className="hint">
                      {L('Source', 'المصدر')}: <code>{plugin.source}</code> · {L('installed', 'متسطّبة')}{' '}
                      {new Date(plugin.installedAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}
                    </p>
                    <h4>{L('Permissions', 'الصلاحيات')}</h4>
                    {plugin.permissions.length ? (
                      <ul className="mcp-tools">
                        {plugin.permissions.map((permission) => (
                          <li key={permission}>
                            <code>{permissionLabel(permission, ar)}</code>
                            <span>
                              {plugin.approvedPermissions.includes(permission)
                                ? L('approved', 'موافق عليها')
                                : L('not approved yet — enabling will ask', 'لسه مش موافق عليها — التفعيل هيسأل')}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="hint">{L('None. It cannot reach the network, the filesystem or an MCP server.', 'لا شيء. مش قادرة توصل للشبكة أو الملفات أو سيرفر MCP.')}</p>
                    )}
                    {plugin.commands.length > 0 && (
                      <>
                        <h4>{L('Commands', 'الأوامر')}</h4>
                        <ul className="mcp-tools">
                          {plugin.commands.map((command) => (
                            <li key={command.name}>
                              <code>/{command.name}</code>
                              <span>
                                {command.description}
                                {command.argumentHint ? ` (${command.argumentHint})` : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {plugin.tools.length > 0 && (
                      <>
                        <h4>{L('Tools', 'الأدوات')}</h4>
                        <ul className="mcp-tools">
                          {plugin.tools.map((tool) => (
                            <li key={tool.name}>
                              <code>{tool.name}</code>
                              <span>
                                {tool.description} · {tool.handler === 'http' ? L('network call', 'طلب شبكة') : L('local template', 'قالب محلي')}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {plugin.mcpServers.length > 0 && (
                      <>
                        <h4>{L('MCP servers', 'سيرفرات MCP')}</h4>
                        <ul className="mcp-tools">
                          {plugin.mcpServers.map((server) => (
                            <li key={server.name}>
                              <code>{server.name}</code>
                              <span className="mono" dir="ltr">
                                {server.url || server.command}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {plugin.promptPacks.length > 0 && (
                      <>
                        <h4>{L('Prompt packs', 'حزم التعليمات')}</h4>
                        <ul className="mcp-tools">
                          {plugin.promptPacks.map((pack) => (
                            <li key={pack}>
                              <code>{pack}</code>
                              <span>{L('added to the system prompt while enabled', 'بتتضاف لتعليمات النظام وهي مفعّلة')}</span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <h3>{L('Available plugins', 'إضافات متاحة')}</h3>
            <p className="hint">
              {L('These ship with the app and use the same manifest format as any plugin you install.', 'دي بتيجي مع التطبيق وبتستخدم نفس صيغة الملف بتاعة أي إضافة.')}
            </p>
          </div>
        </div>
        <ul className="mcp-list">
          {catalog.map((entry) => {
            const installed = entry.installed || installedSlugs.has(entry.slug);
            return (
              <li key={entry.id} className="mcp-item">
                <div className="mcp-item-head">
                  <div>
                    <strong>{entry.name}</strong> <span className="hint mono">v{entry.version}</span>
                    <div className="mcp-url">{entry.description}</div>
                    <div className="hint mono" dir="ltr">
                      {entry.commands.length ? entry.commands.map((c) => `/${c}`).join('  ') : ''}
                      {entry.tools.length ? `  ${entry.tools.join(' ')}` : ''}
                    </div>
                  </div>
                  <div className="mcp-actions">
                    {installed ? (
                      <span className="mcp-badge ok">{L('installed', 'متسطّبة')}</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy === entry.id}
                        onClick={() => void install({ catalogId: entry.id }, entry.id)}
                      >
                        {busy === entry.id ? <Loader2 size={13} className="spin" /> : <Package size={13} />} {L('Install', 'تثبيت')}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
