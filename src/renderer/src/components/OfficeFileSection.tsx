import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from './PixelButton';

/**
 * Settings → General: move this office as one .sboffice file
 * (shared/officeTransfer.ts). Export writes the open office; import makes a
 * new office folder from a file (this app's or the herdr plugin's) and offers
 * to open it. Main builds, reads and checks the file; this only picks.
 */
export function OfficeFileSection({ headStyle }: { headStyle: CSSProperties }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [imported, setImported] = useState<string | null>(null);

  const run = async (kind: 'export' | 'import') => {
    setBusy(true); setError(''); setLines([]); setImported(null);
    try {
      if (kind === 'export') {
        const r = await window.cth.officeFileExport();
        if (!r.ok) { if (r.error !== 'cancelled') setError(r.error ?? ''); return; }
        setLines([
          t('settings.general.officeFileExported', { count: r.agents ?? 0, file: r.fileName ?? '' }),
          ...(r.requiredSecrets?.length ? [t('settings.general.officeFileSecrets', { names: r.requiredSecrets.join(', ') })] : []),
          ...(r.warnings ?? [])
        ]);
      } else {
        const r = await window.cth.officeFileImport();
        if (!r.ok) { if (r.error !== 'cancelled') setError(r.error ?? ''); return; }
        setImported(r.home ?? null);
        setLines([t('settings.general.officeFileImported', { path: r.home ?? '', count: r.agents ?? 0 }), ...(r.warnings ?? [])]);
      }
    } finally { setBusy(false); }
  };

  return (
    <div>
      <div style={headStyle}>{t('settings.general.officeFile')}</div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', fontSize: 13, lineHeight: '20px' }}>
        <span style={{ flex: 1, fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)' }}>{t('settings.general.officeFileDesc')}</span>
        <PixelButton variant="secondary" size="sm" disabled={busy} onClick={() => void run('export')}>{t('settings.general.officeFileExport')}</PixelButton>
        <PixelButton variant="secondary" size="sm" disabled={busy} onClick={() => void run('import')}>{t('settings.general.officeFileImport')}</PixelButton>
      </div>
      {error && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--cth-status-blocked)' }}>{error}</div>}
      {lines.length > 0 && (
        <ul style={{ margin: '8px 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {lines.map((l, i) => (
            <li key={i} style={{ fontSize: 12, lineHeight: '16px', color: i === 0 ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)', wordBreak: 'break-word' }}>{l}</li>
          ))}
        </ul>
      )}
      {imported && (
        <div style={{ marginTop: 8 }}>
          <PixelButton variant="primary" size="sm" onClick={() => void window.cth.changeHome(imported, 'fresh')}>{t('settings.general.officeFileOpen')}</PixelButton>
        </div>
      )}
    </div>
  );
}
