import { useEffect, useRef, useState } from 'react'
import { bridge, type SwapStatus } from '../lib/bridge'
import type { AppConfig } from '../lib/config'
import type { Detection } from '../lib/detect'
import { errText } from '../lib/errors'
import { fetchLatestRelease, pickAsset, type SwapRelease } from '../lib/llamaSwapRelease'
import {
  fetchLatestRelease as fetchLatestBasalt,
  pickAsset as pickBasaltAsset,
  compareVersions,
  type BasaltRelease,
} from '../lib/basaltRelease'
import { useComponentUpdate } from '../lib/useComponentUpdate'
import { useUpdateFlow } from '../lib/useUpdateFlow'
import { Progress } from '../components/Progress'
import { ConflictDialog } from '../components/ConflictDialog'

interface ServerPageProps {
  cfg: AppConfig
  detection: Detection
  onSaveConfig: (next: AppConfig) => Promise<void>
  /** Shared 2s status poll (the sidebar dot uses it too). */
  status: SwapStatus | null
}

export function ServerPage({ cfg, detection, onSaveConfig, status }: ServerPageProps) {
  const isBasalt = cfg.serverBackend === 'basalt'
  const [latest, setLatest] = useState<SwapRelease | BasaltRelease | null>(null)
  const [conflict, setConflict] = useState(false)
  const [logs, setLogs] = useState<string[]>([])
  const [showLogs, setShowLogs] = useState(false)
  const [startConflict, setStartConflict] = useState(false)
  const showLogsRef = useRef(showLogs)
  showLogsRef.current = showLogs

  const basaltInstallFound =
    isBasalt && !!(cfg.basaltDir || cfg.basaltExe)
  const installed: string | number | null = isBasalt
    ? (cfg.basaltInstalled ?? (basaltInstallFound ? 'found' : null))
    : cfg.llamaSwapInstalled
  const portBusy = !!status?.portBusy

  const check = async () => {
    setPhase({ status: 'checking' })
    try {
      setLatest(isBasalt ? await fetchLatestBasalt() : await fetchLatestRelease())
      setPhase({ status: 'idle' })
    } catch (e) {
      setPhase({ status: 'error', message: errText(e, 'update check failed') })
    }
  }

  const { phase, setPhase, setBusy, busyAny, phaseLine, progress } = useUpdateFlow(check)
  const { backups, refresh, rollback, rollbackLabel } = useComponentUpdate(
    isBasalt ? 'basalt' : 'llama-swap',
    setPhase,
    setBusy,
    isBasalt ? /v(\d+(?:\.\d+)*)/ : /v(\d+)/,
    (version) =>
      isBasalt
        ? onSaveConfig({ ...cfg, basaltInstalled: version })
        : onSaveConfig({ ...cfg, llamaSwapInstalled: Number(version) }),
  )

  useEffect(() => {
    if (cfg.checkUpdatesOnStart) void check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Log tail: only while the page is mounted and the terminal is open.
  useEffect(() => {
    const tick = async () => {
      if (showLogsRef.current) setLogs(await bridge.llamaSwapLogs(200))
    }
    void tick()
    const id = setInterval(() => void tick(), 2000)
    return () => clearInterval(id)
  }, [])

  const updateLabel = !latest
    ? null
    : installed === null
      ? `Install ${isBasalt ? 'basalt' : 'llama-swap'}`
      : isBasalt
        ? compareVersions(latest.version as string, installed as string) > 0
          ? `Update to v${latest.version}`
          : null
        : (latest as SwapRelease).version > (installed as number)
          ? `Update to v${(latest as SwapRelease).version}`
          : null

  const runUpdate = async (adopt: boolean) => {
    if (!latest) return
    const os = detection.os === 'unknown' ? null : detection.os
    const arch = detection.arch === 'unknown' ? null : detection.arch
    setConflict(false)
    if (!os || !arch) {
      setPhase({ status: 'error', message: 'OS/arch not detected — re-run the wizard' })
      return
    }
    const asset = isBasalt
      ? pickBasaltAsset(latest as BasaltRelease, os as 'win' | 'linux')
      : pickAsset(latest as SwapRelease, os, arch)
    if (!asset) {
      setPhase({ status: 'error', message: `no ${isBasalt ? 'basalt' : 'llama-swap'} asset for ${os} ${arch}` })
      return
    }
    setBusy(true)
    try {
      if (portBusy && !adopt) {
        setPhase({ status: 'installing', message: `stopping ${isBasalt ? 'basalt' : 'llama-swap'}…` })
        await bridge.stopLlamaSwap()
      }
      setPhase({ status: 'downloading', message: `downloading ${asset.name}…` })
      await bridge.downloadAndStage(isBasalt ? 'basalt' : 'llama-swap', asset.url, asset.sha256)
      setPhase({ status: 'installing', message: 'installing…' })
      const backup = await bridge.swapComponent(isBasalt ? 'basalt' : 'llama-swap')
      const versionLabel = latest.version as string
      await onSaveConfig(
        isBasalt
          ? { ...cfg, basaltInstalled: versionLabel }
          : { ...cfg, llamaSwapInstalled: Number(versionLabel) },
      )
      setPhase({
        status: 'done',
        message:
          (backup ? 'done — previous install kept as a backup (rollback available)' : 'installed') +
          (isBasalt ? ' — point Settings → basalt.exe at the new install to use it.' : ''),
      })
      await refresh()
    } catch (e) {
      setPhase({ status: 'error', message: errText(e, 'update failed') })
    } finally {
      setBusy(false)
    }
  }

  const startUpdate = async () => {
    if (!latest) return
    if (portBusy) {
      setConflict(true)
      return
    }
    await runUpdate(false)
  }

  // --- start/stop -----------------------------------------------------------

  const doStart = async (stopFirst: boolean) => {
    setStartConflict(false)
    setBusy(true)
    try {
      if (stopFirst) await bridge.stopLlamaSwap()
      const res = await bridge.startLlamaSwap()
      if (res.error === 'port-in-use') {
        setStartConflict(true)
        return
      }
      if (res.error) {
        setPhase({
          status: 'error',
          message:
            res.error === 'not-installed'
              ? 'install llama-swap first'
              : res.error === 'no-config'
                ? 'no config yet — add a model in the Models page'
                : res.error === 'llama-cpp-not-installed'
                  ? 'install llama.cpp first (the config points at it)'
                  : res.error,
        })
        return
      }
      setPhase({ status: 'done', message: `started (pid ${res.pid})` })
    } finally {
      setBusy(false)
    }
  }

  const startClick = () => {
    if (portBusy) setStartConflict(true)
    else void doStart(false)
  }

  const doStop = async () => {
    setBusy(true)
    try {
      const r = await bridge.stopLlamaSwap()
      setPhase({
        status: r.stopped ? 'done' : 'error',
        message: r.stopped
          ? r.unloaded
            ? 'model unloaded'
            : `stopped (exit code ${r.exitCode ?? 'n/a'})`
          : 'not running (or not found)',
      })
    } finally {
      setBusy(false)
    }
  }

  const doRestart = async () => {
    setBusy(true)
    try {
      const r = await bridge.restartLlamaSwap()
      if (r.error) setPhase({ status: 'error', message: r.error })
      else setPhase({ status: 'done', message: `restarted (pid ${r.pid})` })
    } finally {
      setBusy(false)
    }
  }

  // --- render ---------------------------------------------------------------

  const upToDate =
    latest !== null && installed !== null
      ? isBasalt
        ? compareVersions(latest.version as string, installed as string) <= 0
        : (latest as SwapRelease).version <= (installed as number)
      : false

  return (
    <>
      <h2 className="text-lg font-semibold text-neutral-100">Server</h2>
      <p className="mt-1 text-sm text-neutral-500">{isBasalt ? 'basalt' : 'llama-swap'} — start, stop, logs and updates.</p>

      <section className="mt-4 rounded-lg border border-neutral-800 bg-neutral-900/60 p-4">
        <dl className="space-y-1 text-sm">
          <div className="flex justify-between">
            <dt className="text-neutral-500">status</dt>
            <dd className="flex items-center gap-2 font-mono text-neutral-200">
              {status?.portBusy
                ? status.managed
                  ? `running (managed, pid ${status.pid})`
                  : 'running (external)'
                : 'stopped'}
              {status?.portBusy && (
                <button
                  type="button"
                  onClick={() => void bridge.openUrl(`http://localhost:${isBasalt ? cfg.basaltPort : cfg.llamaSwapPort}/`)}
                  className="text-xs text-sky-400 underline decoration-sky-700 transition-colors hover:text-sky-300"
                >
                  open dashboard
                </button>
              )}
            </dd>
          </div>
          {status && status.models.length > 0 && (
            <div className="flex justify-between">
              <dt className="text-neutral-500">models</dt>
              <dd
                className="max-w-[60%] truncate font-mono text-neutral-200"
                title={status.models.map((m) => m.model).join(', ')}
              >
                {status.models.map((m) => m.model).join(', ')}
              </dd>
            </div>
          )}
          <div className="flex justify-between">
            <dt className="text-neutral-500">installed</dt>
            <dd className="font-mono text-neutral-200">{installed === null ? '—' : `v${installed}`}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-neutral-500">latest</dt>
            <dd className="font-mono text-neutral-200">{latest ? `v${latest.version}` : 'not checked'}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-neutral-500">backups</dt>
            <dd className="font-mono text-neutral-200">{backups.length}</dd>
          </div>
        </dl>

        <div className="mt-4 flex flex-wrap gap-2">
          {status?.portBusy ? (
            <>
              <button
                type="button"
                onClick={() => void doStop()}
                disabled={busyAny}
                className="rounded-md border border-amber-700 px-4 py-1.5 text-sm font-medium text-amber-300 transition-colors hover:border-amber-500 disabled:opacity-50"
              >
                {isBasalt ? 'Unload' : 'Stop'}
              </button>
              {status.managed && (
                <button
                  type="button"
                  onClick={() => void doRestart()}
                  disabled={busyAny}
                  className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:border-neutral-500 disabled:opacity-50"
                >
                  Restart
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={startClick}
              disabled={busyAny}
              className="rounded-md bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-emerald-600 disabled:cursor-wait disabled:opacity-60"
            >
              Start
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:border-neutral-500"
          >
            {showLogs ? 'Hide logs' : 'Logs'}
          </button>
          <button
            type="button"
            onClick={() => void check()}
            disabled={busyAny}
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:border-neutral-500 disabled:opacity-50"
          >
            {phase.status === 'checking' ? 'Checking…' : 'Check for updates'}
          </button>
          <button
            type="button"
            onClick={() =>
              void bridge.openUrl(
                latest
                  ? isBasalt
                    ? `https://github.com/jesdga95/basalt/releases/tag/v${latest.version}`
                    : `https://github.com/mostlygeek/llama-swap/releases/tag/v${latest.version}`
                  : isBasalt
                    ? 'https://github.com/jesdga95/basalt/releases'
                    : 'https://github.com/mostlygeek/llama-swap/releases',
              )
            }
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:border-neutral-500"
          >
            Release notes
          </button>
          {updateLabel && (
            <button
              type="button"
              onClick={() => void startUpdate()}
              disabled={busyAny}
              className="rounded-md bg-sky-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-sky-500 disabled:cursor-wait disabled:opacity-60"
            >
              {updateLabel}
            </button>
          )}
          {backups.length > 0 && (
            <button
              type="button"
              onClick={() => void rollback()}
              disabled={busyAny}
              className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:border-neutral-500 disabled:opacity-50"
            >
              {rollbackLabel}
            </button>
          )}
          {backups.length > 0 && (
            <button
              type="button"
              onClick={() => void bridge.openPath(`${cfg.installDir}/backups/${isBasalt ? 'basalt' : 'llama-swap'}`)}
              className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-500 transition-colors hover:border-neutral-500 hover:text-neutral-300"
            >
              Open backups
            </button>
          )}
        </div>

        {showLogs && (
          <pre className="mt-3 max-h-48 overflow-auto rounded border border-neutral-800 bg-neutral-950 p-2 font-mono text-[11px] leading-4 text-neutral-300">
            {logs.length ? logs.join('\n') : 'no output yet'}
          </pre>
        )}
        {upToDate && latest && <p className="mt-3 text-xs text-emerald-600">Up to date (v{installed}).</p>}
        {phaseLine && <p className="mt-3 text-xs text-neutral-400">{phaseLine}</p>}
        {progress?.component === (isBasalt ? 'basalt' : 'llama-swap') && phase.status === 'downloading' && <Progress p={progress} />}
        {phase.status === 'done' && <p className="mt-3 text-xs text-emerald-600">{phase.message}</p>}
        {phase.status === 'error' && (
          <p role="alert" className="mt-3 text-xs text-red-400">
            {phase.message}
          </p>
        )}
      </section>

      {startConflict && (
        <ConflictDialog
          title={`Port ${cfg.llamaSwapPort} is in use`}
          body="Something is already listening — likely a llama-swap started outside this app."
          primary={{ label: 'Stop & start', onClick: () => void doStart(true) }}
          secondary={{ label: 'Adopt (leave it running)', onClick: () => setStartConflict(false) }}
          cancel={{ label: 'Cancel', onClick: () => setStartConflict(false) }}
        />
      )}
      {conflict && (
        <ConflictDialog
          title={`Port ${cfg.llamaSwapPort} is in use`}
          body="Something is already listening — likely a llama-swap started outside this app."
          primary={{ label: 'Stop & take over', onClick: () => void runUpdate(false) }}
          secondary={{ label: 'Adopt (update without stopping)', onClick: () => void runUpdate(true) }}
          cancel={{ label: 'Cancel', onClick: () => setConflict(false) }}
        />
      )}
    </>
  )
}
