import {
  getLocalDaemonRunFilePath,
  getLocalDaemonSocketPath,
  readLocalDaemonRunFile,
} from './local-ipc';
import { getInstallationProfile } from './installation-profile';
import type { PlatformKind } from '../platform-kind';

// Keep this file in sync with local-terminal.cjs. Electron main consumes the
// CommonJS export while the CLI daemon consumes this TypeScript module.
export function getLocalTerminalSocketPath(platform?: PlatformKind, pipeSuffix?: string): string {
  if (process.platform === 'win32' && !pipeSuffix) {
    const endpoint = readLocalDaemonRunFile(getLocalDaemonRunFilePath(platform)).terminalSocketPath;
    if (!endpoint) throw new Error('local_terminal_endpoint_missing');
    return endpoint;
  }
  // Same 0700 run dir as the control/probe sockets — never a world-writable
  // shared tmpdir, so other local users cannot squat or symlink the
  // well-known path (S1).
  return getLocalDaemonSocketPath(
    `${getInstallationProfile(platform).namespace}-terminal`,
    platform,
    pipeSuffix
  );
}

/**
 * Discovers the active terminal socket path from `daemon.json` when published
 * (required on Windows and for deep `LODY_DATA_DIR` / S1 private short-dir
 * fallback), and falls back to `getLocalTerminalSocketPath` on Unix for older
 * daemon run files that omit `terminalSocketPath`.
 */
export function resolveLocalTerminalSocketPath(
  platform?: PlatformKind,
  runFilePath: string = getLocalDaemonRunFilePath(platform)
): string {
  if (process.platform === 'win32') {
    const runFile = readLocalDaemonRunFile(runFilePath);
    const published = runFile.terminalSocketPath?.trim();
    if (!published) throw new Error('local_terminal_endpoint_missing');
    return published;
  }
  try {
    const runFile = readLocalDaemonRunFile(runFilePath);
    const published = runFile.terminalSocketPath?.trim();
    if (published) {
      return published;
    }
  } catch {}
  return getLocalTerminalSocketPath(platform);
}
