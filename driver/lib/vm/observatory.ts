import type {EventEmitter} from 'node:events';
import {URL} from 'node:url';

import type {AppiumLogger} from '@appium/types';
import {retryInterval} from 'asyncbox';

import {errorMessage} from '../util/index.js';
import {DartVmConnectionClosedError, IsolateSocket, normalizeIsolateId} from './isolate_socket.js';
import {LogMonitor, type LogEntry} from './log-monitor.js';

/** What the connection to the Dart VM Service needs from its owner. */
type LogHost = {log: AppiumLogger};

// Dart 3 VM service announcement in Android logcat and iOS syslog.
const VM_SERVICE_URL_PATTERN = /The Dart VM service is listening on (http:\/\/[\w:/=.[\]-]+)/;

const moduleCheckIntervalCount = 30;
const moduleCheckIntervalMs = 500;

// The VM service URL is only known once it's been printed to the device log (see
// 'waitForVmServiceUrl'), which is right when the VM service starts listening - not
// necessarily right when it's ready to service RPC calls. That gap is normally sub-second, but
// on a slower/real device it can occasionally outlast a single connection attempt, so a handful
// of quick retries here absorbs the race without needing 'maxRetryCount'/'retryBackoffTime'
// (which only govern waiting for the log line itself, not this connection) (fork change).
const socketConnectRetryCount = 5;
const socketConnectRetryIntervalMs = 1000;

// Set when the VM service was reachable but no isolate registered flutter_driver's extension:
// the app under test isn't calling `enableFlutterDriverExtension()` - most often a build without
// the flag that guards it, or an old build still installed (with `noReset`, an installed app is
// not replaced by a newer build). Reported in the thrown error so the client sees the cause, not
// only "check the server log", and not retried (fork change).
const missingExtensionReason =
  `the app under test did not register the flutter_driver extension ("ext.flutter.driver") ` +
  `within ${(moduleCheckIntervalCount * moduleCheckIntervalMs) / 1000}s. Make sure it calls ` +
  `enableFlutterDriverExtension() before runApp() (check the build flags that enable it), ` +
  `and that the installed app is the build you expect`;

async function selectFlutterDriverIsolate(
  this: LogHost,
  socket: IsolateSocket,
  configuredIsolateId?: string | number,
  preferredIsolateId?: string | number,
): Promise<void> {
  // On the first attach an explicitly configured isolate is required. Reconnect may discover a replacement.
  if (configuredIsolateId && !preferredIsolateId) {
    const id = normalizeIsolateId(configuredIsolateId);
    if (!(await socket.hasFlutterDriverExtension(id))) {
      throw new Error(`"ext.flutter.driver" is not found in the given isolate ${configuredIsolateId}`);
    }
    socket.isolateId = id;
    return;
  }

  const vm = await socket.getVM();
  if (!Array.isArray(vm?.isolates)) {
    throw new Error(`Cannot get Dart VM isolate info`);
  }
  if (preferredIsolateId) {
    const preferredId = normalizeIsolateId(preferredIsolateId);
    const preferred = vm.isolates.find(({id}) => normalizeIsolateId(id) === preferredId);
    if (preferred && (await socket.hasFlutterDriverExtension(preferred.id))) {
      socket.isolateId = preferred.id;
      return;
    }
    this.log.info(
      `Previous Flutter driver isolate ${preferredIsolateId} is unavailable. Discovering an active isolate.`,
    );
  }
  this.log.info(`Listing all isolates: ${JSON.stringify(vm.isolates)}`);

  for (const candidate of vm.isolates) {
    if (!(await socket.hasFlutterDriverExtension(candidate.id))) {
      continue;
    }
    // e.g. 'isolates/2978358234363215' or '2978358234363215'
    socket.isolateId = candidate.id;
    this.log.info(
      `Selected Flutter driver isolate: ${candidate.id} (${candidate.name}, group ${candidate.isolateGroupId ?? `unknown`})`,
    );
    return;
  }

  throw new Error(`"ext.flutter.driver" is not found in any Dart isolate`);
}

interface ConnectionOptions {
  setupTimeoutMs?: number;
  preferredIsolateId?: string | number;
}

function instrumentSocketCall(driver: LogHost, socket: IsolateSocket) {
  const originalCall = socket.call.bind(socket);
  socket.call = async (...args: Parameters<IsolateSocket['call']>) => {
    try {
      return await originalCall(...args);
    } catch (e) {
      if (e instanceof DartVmConnectionClosedError) {
        throw e;
      }
      if (!socket.isConnected) {
        throw new DartVmConnectionClosedError(`The Dart VM connection is closed${socket.disconnectDetails}`);
      }
      throw driver.log.errorWithException(e instanceof Error ? e : new Error(JSON.stringify(e)));
    }
  };
}

async function waitForDriverIsolate(
  driver: LogHost,
  socket: IsolateSocket,
  isolateId: string | number | undefined,
  options: ConnectionOptions,
) {
  // A background engine may start before the UI isolate. Retry discovery while the socket is open.
  let closed: DartVmConnectionClosedError | undefined;
  await retryInterval(moduleCheckIntervalCount, moduleCheckIntervalMs, async () => {
    try {
      await selectFlutterDriverIsolate.call(driver, socket, isolateId, options.preferredIsolateId);
    } catch (error) {
      if (!(error instanceof DartVmConnectionClosedError)) {
        throw error;
      }
      closed = error;
    }
  });
  if (closed) {
    throw closed;
  }
}

class ConnectionAttempt {
  private deadline?: NodeJS.Timeout;
  private settled = false;

  constructor(
    private readonly driver: LogHost,
    private readonly socket: IsolateSocket,
    private readonly host: string,
    private readonly isolateId: string | number | undefined,
    private readonly options: ConnectionOptions,
    private readonly finish: (socket: IsolateSocket | null, reason?: string) => void,
  ) {}

  start() {
    this.socket.on('open', this.onOpen);
    this.socket.on('error', this.onError);
    const {driver, host, socket} = this;
    socket.on('close', () => driver.log.info(`Connection to ${host} closed${socket.disconnectDetails}`));
    if (this.options.setupTimeoutMs) {
      this.deadline = setTimeout(this.onTimeout, this.options.setupTimeoutMs);
    }
  }

  private onError = (event: {message?: string; error?: NodeJS.ErrnoException; code?: string}) => {
    // Keep transport diagnostics without copying arbitrary URL paths into the server log.
    const code = event.error?.code ?? event.code;
    const status = /^Unexpected server response: \d{3}\b/.exec(event.message ?? '')?.[0];
    const reason = status ?? (code && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : undefined);
    this.fail(`Connection to ${this.host} failed${reason ? `: ${reason}` : ''}`);
  };
  private onTimeout = () => this.fail(`Connection to ${this.host} timed out`);
  private onOpen = async () => {
    try {
      this.driver.log.info(`Connecting to the Dart VM Service at ${this.host}`);
      instrumentSocketCall(this.driver, this.socket);
      await waitForDriverIsolate(this.driver, this.socket, this.isolateId, this.options);
      this.resolve(this.socket);
    } catch (error) {
      if (errorMessage(error).includes(`"ext.flutter.driver" is not found`)) {
        this.driver.log.debug(errorMessage(error));
        this.fail(`Connected to ${this.host}, but ${missingExtensionReason}`, missingExtensionReason);
        return;
      }
      this.fail(`Cannot set up the connection to ${this.host}: ${errorMessage(error)}`);
    }
  };

  private fail(message: string, reason?: string) {
    if (!this.settled) {
      this.driver.log.error(message);
      this.resolve(null, reason);
    }
  }

  private resolve(result: IsolateSocket | null, reason?: string) {
    if (this.settled) {
      return;
    }
    this.settled = true;
    clearTimeout(this.deadline);
    this.socket.removeListener('open', this.onOpen);
    this.socket.removeListener('error', this.onError);
    if (!result) {
      this.socket.dispose();
    }
    this.finish(result, reason);
  }
}

/**
 * Connects to the Dart VM Service and selects an isolate with the Flutter driver extension,
 * retrying a few times to absorb the brief window right after the VM service starts listening
 * where it isn't reliably connectable yet (fork change). With `setupTimeoutMs`, the retries stay
 * within that overall deadline.
 * @param options Controls the overall setup deadline and the isolate to prefer when reconnecting.
 */
export async function connectSocket(
  this: LogHost,
  vmServiceUrl: string,
  caps: Record<string, any>,
  options: ConnectionOptions = {},
): Promise<IsolateSocket> {
  const host = URL.canParse(vmServiceUrl) ? new URL(vmServiceUrl).host : '(invalid endpoint)';
  const deadline = options.setupTimeoutMs ? Date.now() + options.setupTimeoutMs : undefined;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= socketConnectRetryCount; attempt++) {
    const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
    if (remainingMs !== undefined && remainingMs <= 0) {
      break;
    }
    const result = await attemptConnectSocket.call(this, vmServiceUrl, host, caps, {
      ...options,
      setupTimeoutMs: remainingMs,
    });
    if (result instanceof IsolateSocket) {
      return result;
    }
    lastError = result;
    // The VM service answered, so another attempt would only wait the same 15 s again.
    if (result.message.includes(missingExtensionReason)) {
      break;
    }
    if (attempt < socketConnectRetryCount) {
      this.log.debug(
        `Attempt ${attempt}/${socketConnectRetryCount} to connect to the Dart VM Service failed, ` +
          `retrying in ${socketConnectRetryIntervalMs}ms: ${result.message}`,
      );
      await new Promise((resolve) => setTimeout(resolve, socketConnectRetryIntervalMs));
    }
  }
  throw (
    lastError ??
    new Error(`Cannot connect to the Dart VM Service URL at ${host}. Check the server log for more details`)
  );
}

async function attemptConnectSocket(
  this: LogHost,
  vmServiceUrl: string,
  host: string,
  caps: Record<string, any>,
  options: ConnectionOptions,
): Promise<IsolateSocket | Error> {
  const failure = `Cannot connect to the Dart VM Service URL at ${host}. Check the server log for more details`;
  let socket: IsolateSocket;
  try {
    socket = new IsolateSocket(vmServiceUrl);
  } catch {
    return new Error(failure);
  }
  const {connected, reason} = await new Promise<{connected: IsolateSocket | null; reason?: string}>((resolve) =>
    new ConnectionAttempt(this, socket, host, caps.isolateId, options, (connected, reason) =>
      resolve({connected, reason}),
    ).start(),
  );
  if (!connected) {
    return new Error(reason ? `Connected to the Dart VM Service URL at ${host}, but ${reason}` : failure);
  }
  return connected;
}

export function startVmServiceLogMonitor(logs: EventEmitter): LogMonitor {
  return new LogMonitor(logs, (entry) => extractObservatoryUrl(entry) !== null).start();
}

export async function waitForVmServiceUrl(
  monitor: LogMonitor,
  maxRetryCount?: number,
  retryBackoffTime?: number,
): Promise<URL> {
  const entry = await monitor.waitForLastMatchExist(maxRetryCount, retryBackoffTime);
  const url = entry && extractObservatoryUrl(entry);
  if (!url) {
    throw new Error('No valid Dart VM Service URL was found in the device log.');
  }
  return url;
}

/** Convert the Dart VM Service HTTP endpoint to its WebSocket URL, preserving the auth token. */
export function extractObservatoryUrl(logEntry: LogEntry): URL | null {
  const match = logEntry.message.match(VM_SERVICE_URL_PATTERN);
  if (!match) {
    return null;
  }

  try {
    const url = new URL(match[1]);
    url.protocol = 'ws:';
    url.pathname += 'ws';
    return url;
  } catch {
    return null;
  }
}
