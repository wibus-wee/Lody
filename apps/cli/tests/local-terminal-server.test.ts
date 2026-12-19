import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLocalIpcServerCredentials } from '@lody/shared/node/local-ipc-auth';
import { getLocalTerminalSocketPath } from '@lody/shared/node/local-terminal';
import type { TerminalPtyServiceApi } from '../src/lib/terminal-pty-service';
import {
  startLocalTerminalServer,
  stopLocalTerminalServer,
} from '../src/lib/local-terminal-server';
import type { Logger } from '../src/utils/logger';
import { useTestDataDirectory } from './temporary-installation';

const logger: Logger = {
  debug: vi.fn(),
  trace: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  setLevel: vi.fn(),
  setDebug: vi.fn(),
  child: vi.fn(() => logger),
  close: vi.fn(async () => {}),
} as unknown as Logger;

function createFakeTerminalPtyService() {
  const list = vi.fn(() => []);
  const open = vi.fn(async () => ({ terminalId: 'term-1', cwd: '/tmp' }));
  const attach = vi.fn(() => ({ title: 'sh', scrollback: '' }));
  const input = vi.fn();
  const resize = vi.fn();
  const close = vi.fn();
  const closeSession = vi.fn();
  const onEvent = vi.fn(() => () => {});
  const service: TerminalPtyServiceApi = {
    list,
    open,
    attach,
    input,
    resize,
    close,
    closeSession,
    onEvent,
  } as unknown as TerminalPtyServiceApi;
  return { service, list, open, attach, input, resize, close, closeSession, onEvent };
}

class RawTerminalClient {
  readonly lines: unknown[] = [];
  readonly closed: Promise<void>;
  private buffer = '';
  private readonly waiters = new Set<() => void>();

  constructor(readonly socket: net.Socket) {
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx = this.buffer.indexOf('\n');
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          this.lines.push(JSON.parse(line));
          for (const waiter of [...this.waiters]) waiter();
        }
        idx = this.buffer.indexOf('\n');
      }
    });
    socket.on('error', () => {});
    this.closed = new Promise<void>((resolve) => {
      socket.on('close', () => {
        for (const waiter of [...this.waiters]) waiter();
        resolve();
      });
    });
  }

  writeRaw(data: string): void {
    if (!this.socket.destroyed) {
      this.socket.write(data);
    }
  }

  waitForLine(predicate: (line: unknown) => boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const match = this.lines.find(predicate);
        if (match) {
          this.waiters.delete(check);
          resolve(match);
        } else if (this.socket.destroyed) {
          this.waiters.delete(check);
          reject(new Error('socket closed before expected frame'));
        }
      };
      this.waiters.add(check);
      check();
    });
  }
}

async function connectClient(socketPath: string): Promise<RawTerminalClient> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(socketPath);
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  return new RawTerminalClient(socket);
}

describe('local-terminal-server IPC authentication', () => {
  let tempRoot: string;
  let socketPath: string;
  const fake = createFakeTerminalPtyService();

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-term-auth-'));
    useTestDataDirectory(tempRoot);
    const { pipeSuffix } = getLocalIpcServerCredentials();
    socketPath = getLocalTerminalSocketPath(undefined, pipeSuffix);
    await startLocalTerminalServer({
      logger,
      terminalPtyService: fake.service,
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await stopLocalTerminalServer();
    vi.unstubAllEnvs();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('closes unauthenticated connections and never invokes terminalPtyService', async () => {
    const client = await connectClient(socketPath);
    client.writeRaw(
      `${JSON.stringify({ type: 'list', requestId: 'probe-1', sessionId: 'unauth-sess' })}\n` +
        `${JSON.stringify({ type: 'open', requestId: 'probe-2', sessionId: 'unauth-sess', cols: 80, rows: 24 })}\n` +
        `${JSON.stringify({ type: 'input', terminalId: 'term-1', data: 'id\n' })}\n`
    );

    await client.closed;
    expect(client.lines).toEqual([]);
    expect(fake.list).not.toHaveBeenCalled();
    expect(fake.open).not.toHaveBeenCalled();
    expect(fake.input).not.toHaveBeenCalled();
    expect(fake.onEvent).not.toHaveBeenCalled();
  });

  it('closes connections presenting an invalid token', async () => {
    const client = await connectClient(socketPath);
    client.writeRaw(
      `${JSON.stringify({ type: 'authenticate', token: '0'.repeat(64) })}\n` +
        `${JSON.stringify({ type: 'list', requestId: 'probe-bad', sessionId: 'sess-1' })}\n`
    );

    await client.closed;
    expect(client.lines).toEqual([]);
    expect(fake.list).not.toHaveBeenCalled();
    expect(fake.onEvent).not.toHaveBeenCalled();
  });

  it('closes connections exceeding the bounded unauthenticated handshake buffer', async () => {
    const client = await connectClient(socketPath);
    client.writeRaw('x'.repeat(2048));

    await client.closed;
    expect(client.lines).toEqual([]);
    expect(fake.onEvent).not.toHaveBeenCalled();
  });

  it('accepts valid authenticate handshake and dispatches list, open, and input', async () => {
    const { token } = getLocalIpcServerCredentials();
    const client = await connectClient(socketPath);

    client.writeRaw(`${JSON.stringify({ type: 'authenticate', token })}\n`);
    const authReply = await client.waitForLine(
      (line) =>
        typeof line === 'object' &&
        line !== null &&
        (line as { type?: string }).type === 'authenticated'
    );
    expect(authReply).toEqual({ type: 'authenticated' });
    expect(fake.onEvent).toHaveBeenCalledTimes(1);

    client.writeRaw(
      `${JSON.stringify({ type: 'list', requestId: 'req-1', sessionId: 'sess-1' })}\n`
    );
    const listReply = await client.waitForLine(
      (line) =>
        typeof line === 'object' &&
        line !== null &&
        (line as { requestId?: string }).requestId === 'req-1'
    );
    expect(listReply).toEqual({
      type: 'terminals',
      requestId: 'req-1',
      sessionId: 'sess-1',
      terminals: [],
    });

    client.writeRaw(
      `${JSON.stringify({ type: 'open', requestId: 'req-2', sessionId: 'sess-1', cols: 80, rows: 24 })}\n`
    );
    const openReply = await client.waitForLine(
      (line) =>
        typeof line === 'object' &&
        line !== null &&
        (line as { requestId?: string }).requestId === 'req-2'
    );
    expect(openReply).toEqual({
      type: 'opened',
      requestId: 'req-2',
      terminalId: 'term-1',
      cwd: '/tmp',
    });

    client.writeRaw(`${JSON.stringify({ type: 'input', terminalId: 'term-1', data: 'ls\n' })}\n`);
    await vi.waitFor(() => {
      expect(fake.input).toHaveBeenCalledWith('term-1', 'ls\n');
    });

    client.socket.destroy();
    await client.closed;
  });

  it('supports pipelined authenticate and command frames in a single chunk', async () => {
    const { token } = getLocalIpcServerCredentials();
    const client = await connectClient(socketPath);

    client.writeRaw(
      `${JSON.stringify({ type: 'authenticate', token })}\n` +
        `${JSON.stringify({ type: 'list', requestId: 'pipe-1', sessionId: 'sess-pipe' })}\n`
    );

    const listReply = await client.waitForLine(
      (line) =>
        typeof line === 'object' &&
        line !== null &&
        (line as { requestId?: string }).requestId === 'pipe-1'
    );
    expect(listReply).toEqual({
      type: 'terminals',
      requestId: 'pipe-1',
      sessionId: 'sess-pipe',
      terminals: [],
    });

    client.socket.destroy();
    await client.closed;
  });
});
