// 2026-12-19：写回前总开关关着的提示与一键打开再重试；文案走字典，点击由页面接 relay/toggle。
import { t } from '../lib/i18n/index.ts'

/**
 * 一键搭建第八步的「总开关关着」提示条。
 *
 * 只负责显示：是否出现由页面按 `/api/relay/status` 的 `enabled` 判断，
 * 打开开关与重试写回也在页面那一侧（`AISetupPage`），这里不碰接口。
 */
export function SetupRelaySwitchPrompt({ busy, error, onEnable }: { busy: boolean; error: string; onEnable: () => void }) {
  return (
    <div className="rounded-lg border border-border p-4 text-sm">
      <p className="font-medium text-foreground-strong">{t('panel.setup.relayOffTitle')}</p>
      <p className="mt-1 text-foreground-muted">{t('panel.setup.relayOffHint')}</p>
      <div className="mt-3">
        <button
          type="button"
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onEnable}
          disabled={busy}
        >
          {busy ? t('panel.setup.relayEnabling') : t('panel.setup.relayEnableAndRetry')}
        </button>
      </div>
      {error ? <p className="mt-2 text-error">{error}</p> : null}
    </div>
  )
}
