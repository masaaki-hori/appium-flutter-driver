import {URL} from 'node:url';

import {retryInterval} from 'asyncbox';
import _ from 'lodash';

import type {FlutterDriver} from '../driver.js';
import {decode} from './base64url.js';
import {FlutterCommandTimeoutError} from './errors.js';
import {DartVmConnectionClosedError, IsolateSocket, normalizeIsolateId} from './isolate_socket.js';
import type {LogEntry} from './log-monitor.js';

const truncateLength = 500;
// https://github.com/flutter/flutter/blob/f90b019c68edf4541a4c8273865a2b40c2c01eb3/dev/devicelab/lib/framework/runner.dart#L183
//  e.g. 'Observatory listening on http://127.0.0.1:52817/_w_SwaKs9-g=/'
// https://github.com/flutter/flutter/blob/52ae102f182afaa0524d0d01d21b2d86d15a11dc/packages/flutter_tools/lib/src/resident_runner.dart#L1386-L1389
//  e.g. 'An Observatory debugger and profiler on ${device.device.name} is available at: http://127.0.0.1:52817/_w_SwaKs9-g=/'
export const OBSERVATORY_URL_PATTERN = new RegExp(
  `(Observatory listening on |` +
    `An Observatory debugger and profiler on\\s.+\\sis available at: |` +
    `The Dart VM service is listening on )` +
    `((http|//)[a-zA-Z0-9:/=_\\-.\\[\\]]+)`,
);

const moduleCheckIntervalCount = 30;
const moduleCheckIntervalMs = 500;

// The observatory URL is only known once it's been printed to the device log (see
// 'getObservatoryWsUri'), which is right when the VM service starts listening - not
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
  this: FlutterDriver,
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

function instrumentSocketCall(driver: FlutterDriver, socket: IsolateSocket) {
  const originalCall = socket.call.bind(socket);
  socket.call = async (...args: any[]) => {
    try {
      return await originalCall(...args);
    } catch (e) {
      if (e instanceof DartVmConnectionClosedError) {
        throw e;
      }
      if (!socket.isConnected) {
        throw new DartVmConnectionClosedError(`The Dart VM connection is closed${socket.disconnectDetails}`);
      }
      driver.log.errorWithException(e instanceof Error ? e : new Error(JSON.stringify(e)));
      // Re-throw (rather than resolving to undefined) so callers see the real failure
      // (e.g. a VM service RPC error) instead of a confusing secondary TypeError from
      // dereferencing an undefined result (fork change)
      throw e;
    }
  };
}

async function waitForDriverIsolate(
  driver: FlutterDriver,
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
    private readonly driver: FlutterDriver,
    private readonly socket: IsolateSocket,
    private readonly host: string,
    private readonly isolateId: string | number | undefined,
    private readonly options: ConnectionOptions,
    private readonly finish: (socket: IsolateSocket | null, reason?: string) => void,
  ) {}

  start() {
    this.socket.on('open', this.onOpen);
    this.socket.on('error', this.onError);
    this.socket.on('timeout', this.onTimeout);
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
      this.driver.log.info(`Connecting to Dart Observatory at ${this.host}`);
      instrumentSocketCall(this.driver, this.socket);
      await waitForDriverIsolate(this.driver, this.socket, this.isolateId, this.options);
      this.resolve(this.socket);
    } catch (error) {
      if (String(error?.message).includes(`"ext.flutter.driver" is not found`)) {
        this.driver.log.debug(error.message);
        this.fail(`Connected to ${this.host}, but ${missingExtensionReason}`, missingExtensionReason);
        return;
      }
      this.fail(`Cannot set up the connection to ${this.host}: ${error.message}`);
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
    this.socket.removeListener('timeout', this.onTimeout);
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
  this: FlutterDriver,
  dartObservatoryURL: string,
  caps: Record<string, any>,
  options: ConnectionOptions = {},
): Promise<IsolateSocket> {
  const host = URL.canParse(dartObservatoryURL) ? new URL(dartObservatoryURL).host : '(invalid endpoint)';
  const deadline = options.setupTimeoutMs ? Date.now() + options.setupTimeoutMs : undefined;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= socketConnectRetryCount; attempt++) {
    const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
    if (remainingMs !== undefined && remainingMs <= 0) {
      break;
    }
    const result = await attemptConnectSocket.call(this, dartObservatoryURL, host, caps, {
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
        `Attempt ${attempt}/${socketConnectRetryCount} to connect to the Dart Observatory failed, ` +
          `retrying in ${socketConnectRetryIntervalMs}ms: ${result.message}`,
      );
      await new Promise((resolve) => setTimeout(resolve, socketConnectRetryIntervalMs));
    }
  }
  throw (
    lastError ??
    new Error(`Cannot connect to the Dart Observatory URL at ${host}. Check the server log for more details`)
  );
}

async function attemptConnectSocket(
  this: FlutterDriver,
  dartObservatoryURL: string,
  host: string,
  caps: Record<string, any>,
  options: ConnectionOptions,
): Promise<IsolateSocket | Error> {
  const failure = `Cannot connect to the Dart Observatory URL at ${host}. Check the server log for more details`;
  let socket: IsolateSocket;
  try {
    socket = new IsolateSocket(dartObservatoryURL);
  } catch {
    return new Error(failure);
  }
  const {connected, reason} = await new Promise<{connected: IsolateSocket | null; reason?: string}>((resolve) =>
    new ConnectionAttempt(this, socket, host, caps.isolateId, options, (connected, reason) =>
      resolve({connected, reason}),
    ).start(),
  );
  if (!connected) {
    return new Error(reason ? `Connected to the Dart Observatory URL at ${host}, but ${reason}` : failure);
  }
  return connected;
}

/**
 * Fetches isolate metadata from the connected Flutter VM service.
 */
export async function executeGetIsolateCommand(this: FlutterDriver, isolateId: string | number) {
  this.log.debug(`>>> getIsolate`);
  const isolate = await (this.socket as IsolateSocket).getIsolate(isolateId);
  this.log.debug(`<<< ${_.truncate(JSON.stringify(isolate), {length: truncateLength})}`);
  return isolate;
}

/**
 * Fetches VM metadata from the connected Flutter VM service.
 */
export async function executeGetVMCommand(this: FlutterDriver) {
  this.log.debug(`>>> getVM`);
  const vm = await (this.socket as IsolateSocket).getVM();
  this.log.debug(`<<< ${_.truncate(JSON.stringify(vm), {length: truncateLength})}`);
  return vm;
}

/**
 * Send a command through the active Flutter transport, preserving the extension response envelope.
 */
export function sendFlutterCommand(
  driver: FlutterDriver,
  args: {command: string; [key: string]: unknown},
  replyTimeout?: number | null,
) {
  return driver.desktopChromium
    ? driver.desktopChromium.execute(args, undefined, replyTimeout)
    : driver.socket!.executeSocketCommand(args, replyTimeout ?? undefined);
}

export async function executeElementCommand(
  this: FlutterDriver,
  command: string,
  elementBase64?: string,
  extraArgs = {},
  replyTimeout?: number | null,
) {
  const elementObject = elementBase64 ? JSON.parse(decode(elementBase64)) : {};
  const serializedCommand = {...elementObject, ...extraArgs, command};
  this.log.debug(`>>> ${JSON.stringify(serializedCommand)}`);
  const data = await sendFlutterCommand(this, serializedCommand, replyTimeout);
  this.log.debug(`<<< ${JSON.stringify(data)} | previous command ${command}`);
  if (!data) {
    throw new Error(
      `Cannot execute command ${command}, no response from the Dart VM. Check the server log for the connection error`,
    );
  }
  if (data.isError) {
    // Flutter Driver returns TimeoutException as a message without an error code.
    // Match its command-specific prefix so exception details and stack traces can vary.
    if (typeof data.response === 'string' && data.response.startsWith(`Timeout while executing ${command}:`)) {
      throw new FlutterCommandTimeoutError(data.response);
    }
    throw new Error(`Cannot execute command ${command}, server response ${JSON.stringify(data, null, 2)}`);
  }
  return data.response;
}

/**
 * Extracts the Flutter observatory URL from a device log entry.
 */
export function extractObservatoryUrl(logEntry: LogEntry): URL | null {
  const match = logEntry.message.match(OBSERVATORY_URL_PATTERN);
  if (!match) {
    return null;
  }

  try {
    const result = new URL(match[2]);
    result.protocol = `ws`;
    result.pathname += `ws`;
    return result;
  } catch {
    return null;
  }
}
